import { useEffect, useMemo, useState } from "react";
import { parseChart } from "../../lib/chart/parseChart.js";
import { buildPlayablePartTrack } from "../../lib/chart/tempoMap.js";
import { buildVocalTrack, vocalNoteCount } from "../../lib/chart/vocals.js";
import { applyLyricScript } from "../../../shared/jaLyrics.js";
import { songSectionList } from "../../../shared/partTracks.js";
import { versionLeadInMs } from "../../../shared/projectFile.js";
import { DIFF } from "../../data/difficultyMetadata.js";
import { GENERATION_DIFFICULTIES } from "../../data/generationSettings.js";
import { t } from "../../i18n/index.js";
import { emptyFinalSlots, FINAL_SLOT_ORDER, getVersionDifficulty } from "../../services/finalChart.js";
import { newVersionId } from "../../services/songSchema.js";
import { nextEditName } from "./edit/chartEditor.js";
import { STEM_ICONS } from "./LiveScore.jsx";
import { useLyricSets } from "./vocals/LyricSets.jsx";
import { isEditTab } from "./WorkTabs.jsx";
import {
  importedPartTakes,
  importedVocalTakes,
  listedPartTakes,
  patchMeta,
  withFinalPhrases,
} from "./partTakes.js";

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

// A part's final slots as dots (E M H X), each in its difficulty's colour
// when something fills it. `filled` maps a difficulty to whether it does.
// `single` (vocals): one take serves every difficulty, so one dot instead.
export function PartSlotDots({ filled, single }) {
  if (single) {
    return (
      <span className="part-dots single" aria-hidden="true">
        <i className={FINAL_SLOT_ORDER.some((difficulty) => filled[difficulty]) ? "on tone-purple" : ""} />
      </span>
    );
  }
  return (
    <span className="part-dots" aria-hidden="true">
      {FINAL_SLOT_ORDER.map((difficulty) => (
        <i
          key={difficulty}
          className={filled[difficulty] ? `on tone-${GENERATION_DIFFICULTIES.find((option) => option.id === difficulty)?.tone || "red"}` : ""}
        />
      ))}
    </span>
  );
}

// What a part's pill says on hover: its name and the difficulties it fills
// (on vocals, whether anything is in the final chart).
export function partSlotTitle(partName, filled, single) {
  if (single) {
    return t("{part}: {summary}", {
      part: partName,
      summary: FINAL_SLOT_ORDER.some((difficulty) => filled[difficulty])
        ? t("in the final chart")
        : t("nothing in the final chart yet"),
    });
  }
  const names = FINAL_SLOT_ORDER.filter((difficulty) => filled[difficulty]).map((difficulty) => DIFF[difficulty]?.name || difficulty);
  return t("{part}: {summary}", { part: partName, summary: names.length ? names.join(", ") : t("nothing in the final chart yet") });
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

// One part's takes and slots. What the part holds is saved in the song
// (project.songParts[part]): the model's takes, the final slots, and the
// takes removed or renamed (imported ones are removed by this list alone).
// `imported`: the takes the imported song has for the part, from a chart
// with `importedLeadInMs` of lead-in.
function usePartTakes(project, part, imported, importedLeadInMs = 0) {
  const saved = project.songParts?.[part] || null;
  const [selectedId, setSelectedId] = useState("");
  const savedTakes = saved?.takes;
  const generated = useMemo(() => (Array.isArray(savedTakes) ? savedTakes : []), [savedTakes]);
  const removedKey = (saved?.removed || []).join(",");
  const importedMeta = saved?.meta;
  const takes = useMemo(
    () => listedPartTakes(imported, {
      takes: generated,
      removed: removedKey ? removedKey.split(",") : [],
      meta: importedMeta,
    }, part),
    [imported, generated, removedKey, importedMeta, part]
  );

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
  // What the stage and compare show: a take in the final chart with the
  // final chart's star power, solos and fills.
  const shownTakes = useMemo(
    () => withFinalPhrases(takes, slots, part, importedLeadInMs),
    [takes, slots, part, importedLeadInMs]
  );

  // A take the part's model just made is the one on stage; a picked take
  // that's gone (another song, or removed) gives way to the newest one. Both
  // are picked while rendering, so the stage never shows a frame of the old
  // take (or none) between a run ending and its take.
  const justMade = project.justGeneratedId;
  const [shownJustMade, setShownJustMade] = useState("");
  if (justMade !== shownJustMade && takes.some((take) => take.id === justMade)) {
    setShownJustMade(justMade);
    setSelectedId(justMade);
  } else if (!takes.some((take) => take.id === selectedId)) {
    const newest = takes[takes.length - 1]?.id || "";
    if (newest !== selectedId) setSelectedId(newest);
  }

  const save = (patch) => project.saveSongPart?.(part, {
    // What else the part keeps (the vocals an import brought) stays.
    ...(saved || {}),
    takes: generated,
    slots,
    removed: removedKey ? removedKey.split(",") : [],
    meta: importedMeta || {},
    ...patch,
  });

  const savePartEdit = (take, { noteCount, settings = {}, patch, extra = null }) => {
    const now = Date.now();
    const own = generated.find((item) => item.id === take.id);
    if (own?.meta?.edited) {
      save({
        takes: generated.map((item) => (item.id === take.id
          ? { ...item, updatedAt: now, meta: { ...item.meta, noteCount }, ...patch(item) }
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
      settings: { ...(take.settings || {}), ...settings, model: "Edited" },
      meta: { ...(own?.meta || {}), durationSec: take.meta?.durationSec || 0, noteCount, edited: true, editedFromId: take.id },
      ...patch(null),
    };
    delete copy.meta.customName;
    save({
      takes: [...generated, copy],
      slots: Object.fromEntries(Object.entries(slots).map(([key, value]) => [key, value === take.id ? id : value])),
      ...(extra || {}),
    });
    setSelectedId(id);
    return id;
  };

  return {
    id: part,
    takes: shownTakes,
    slots,
    selectedId,
    select: setSelectedId,
    // A take made here rather than by a run (the vocals Lyrics tab): kept,
    // put in the slots nothing fills yet, and shown.
    addTake: (take) => {
      save({
        takes: [...generated, take],
        slots: Object.fromEntries(Object.entries(slots).map(([key, value]) => [key, value || take.id])),
      });
      setSelectedId(take.id);
    },
    // A take fills one slot; picking another moves it.
    setSlot: (difficulty, id) => {
      const next = Object.fromEntries(Object.entries(slots).map(([key, value]) => [key, value === id ? "" : value]));
      save({ slots: { ...next, [difficulty]: id } });
    },
    // One take serves every difficulty (vocals), so its Final button fills
    // — or empties — all four slots at once, in one save.
    setFinal: (id) => {
      save({ slots: Object.fromEntries(FINAL_SLOT_ORDER.map((difficulty) => [difficulty, id])) });
    },
    updateMeta: (patchById) => {
      const meta = { ...(importedMeta || {}) };
      const nextTakes = generated.map((take) => (patchById[take.id] ? { ...take, meta: patchMeta(take.meta, patchById[take.id]) } : take));
      for (const [id, patch] of Object.entries(patchById)) {
        if (imported.some((take) => take.id === id)) meta[id] = { ...(meta[id] || {}), ...patch };
      }
      save({ takes: nextTakes, meta });
    },
    // A hand edit of a take: `patch(item)` is what changes in it (item is
    // null for the copy). The first edit makes "<name> Edit 1" (the take it
    // came from stays as it was, as on guitar) and moves the final slots the
    // source held onto it; later ones change that copy. Returns the edited
    // take's id. `extra`: more of the part to save with it.
    saveVocals: (take, vocals, extra = null) => savePartEdit(take, {
      noteCount: vocals.lines?.[0]?.notes?.filter((note) => note[3] !== "+").length || 0,
      patch: () => ({ vocals }),
      extra,
    }),
    // A drum or bass take's new `.chart` text (an imported take's copy holds
    // the whole imported chart), at the difficulty it was edited at. `extra`
    // rides along on the saved take (an editor's editHistory, so its Inpaint
    // history survives take switches and reloads).
    saveChart: (take, chartText, difficulty = getVersionDifficulty(take), extra = null) => {
      let noteCount = 0;
      try {
        noteCount = buildPlayablePartTrack(parseChart(chartText, {
          fiveLaneDrums: take?.meta?.fiveLaneDrums === true ? true : null,
        }), part, difficulty).notes.length;
      } catch {
        noteCount = 0;
      }
      return savePartEdit(take, {
        noteCount,
        settings: { difficulty },
        patch: (item) => ({
          chart: { ...item?.chart, text: chartText },
          ...(extra?.editHistory !== undefined ? { editHistory: extra.editHistory } : {}),
        }),
      });
    },
    remove: (list) => {
      const ids = new Set([].concat(list).map((take) => take.id));
      const removed = new Set(removedKey ? removedKey.split(",") : []);
      // Every removed id is named, the model's takes too: a save that only
      // left them out would read as takes it never saw, and keep them.
      for (const take of [...imported, ...generated]) if (ids.has(take.id)) removed.add(take.id);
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
  const { stemPart: part, setStemPart: setPartState } = project;
  const songKey = project.songId || "";
  // What the Edit tab had open when the part changed, for the message on a
  // part that has no take for that difficulty.
  const [editDifficulty, setEditDifficulty] = useState("expert");
  const importedSource = (project.candidateVersions || []).find((version) => version.source === "imported-chart" && version.chart?.text);
  const importedChartText = importedSource?.chart?.text || "";
  const importedDuration = importedSource?.meta?.durationSec || 0;
  // The other parts' imported takes are named as the song's own chart is.
  const importedName = importedSource?.name || undefined;
  const importedFiveLaneDrums = importedSource?.meta?.fiveLaneDrums === true
    || project.importedSong?.meta?.fiveLaneDrums === true;
  // Parsing a chart takes a moment, so it runs only when the chart changes.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const importedDrums = useMemo(
    () => importedPartTakes(importedChartText, "drums", importedDuration, importedName, {
      fiveLaneDrums: importedFiveLaneDrums ? true : null,
    }),
    [importedChartText, importedName, importedFiveLaneDrums],
  );
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const importedBass = useMemo(() => importedPartTakes(importedChartText, "bass", importedDuration, importedName), [importedChartText, importedName]);
  const savedVocals = project.songParts?.vocals?.imported || null;
  const importedVocals = useMemo(() => importedVocalTakes(savedVocals, importedChartText, importedName), [savedVocals, importedChartText, importedName]);
  const importedLeadInMs = versionLeadInMs(importedSource);
  const drums = usePartTakes(project, "drums", importedDrums, importedLeadInMs);
  const bass = usePartTakes(project, "bass", importedBass, importedLeadInMs);
  const vocals = usePartTakes(project, "vocals", importedVocals);
  const byPart = { drums, bass, vocals };
  // The song's sections follow its guitar Expert slot's take (see
  // songSectionList). Keyed on the charts' text, not the version objects
  // (which are rebuilt on every render), so a chart isn't read again for
  // nothing.
  const finalTakes = FINAL_SLOT_ORDER.map((difficulty) => project.finalSlotVersions?.[difficulty] || null);
  const songSections = useMemo(
    () => songSectionList({ slotVersions: project.finalSlotVersions, versions: project.candidateVersions, sections: project.songSections }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [...finalTakes.map((take) => take?.chart?.text || ""), ...finalTakes.map((take) => versionLeadInMs(take)), importedChartText, versionLeadInMs(importedSource), project.songSections],
  );
  const other = byPart[part] || null;
  // The song's saved lyrics for the vocals model (Generate on vocals).
  const lyrics = useLyricSets(project, part, vocals);

  // The part a song opens on is picked when the song arrives (in
  // useGenerateProject's imported-song effect, where its takes are in hand).

  // The project resolves compared takes; the other parts' come from here.
  const setPartTakes = project.setPartTakes;
  const drumTakes = drums.takes;
  const bassTakes = bass.takes;
  const vocalTakes = vocals.takes;
  useEffect(() => {
    setPartTakes?.([...drumTakes, ...bassTakes, ...vocalTakes]);
  }, [drumTakes, bassTakes, vocalTakes, setPartTakes]);

  const drumSlots = drums.slots;
  const bassSlots = bass.slots;
  const vocalSlots = vocals.slots;
  // The vocals picked for the final chart (the hardest slot that has a
  // take): their words show over every part's highway.
  const lyricScript = lyrics.japanese ? lyrics.script : "romaji";
  const lyricReadings = lyrics.japanese ? lyrics.picked?.readings || null : null;
  const lyricTrack = useMemo(() => {
    for (const difficulty of [...FINAL_SLOT_ORDER].reverse()) {
      const take = vocalSlots[difficulty] && vocalTakes.find((item) => item.id === vocalSlots[difficulty]);
      const raw = take?.vocals;
      if (raw) {
        try {
          return buildVocalTrack(applyLyricScript(raw, lyricScript, lyricReadings));
        } catch {
          return take.track || null;
        }
      }
      if (take?.track) return take.track;
    }
    return null;
  }, [vocalSlots, vocalTakes, lyricScript, lyricReadings]);

  const slotsByPart = useMemo(
    () => ({ guitar: project.cleanedFinalSlots || emptyFinalSlots(), drums: drumSlots, bass: bassSlots, vocals: vocalSlots }),
    [project.cleanedFinalSlots, drumSlots, bassSlots, vocalSlots]
  );
  // Queued runs read these when their turn starts, so a run gets the slots
  // as they stand then, not as they were when it was queued.
  if (project.partSlotsRef) project.partSlotsRef.current = slotsByPart;

  // A part whose model can't redo bars has no Inpaint: there that tab goes
  // to Edit.
  const workTab = project.workTab;
  const openWorkTab = project.openWorkTab;
  const inpaints = project.partInpaints(part);
  useEffect(() => {
    if (!inpaints && workTab === "regen") void openWorkTab?.("edit");
  }, [inpaints, workTab, openWorkTab]);
  // Only vocals have the Lyrics tab: another part goes back to Generate.
  useEffect(() => {
    if (part !== "vocals" && workTab === "lyrics") void openWorkTab?.("generate");
  }, [part, workTab, openWorkTab]);

  // Switching parts keeps the tab. On Inpaint or Edit it also keeps the
  // difficulty: Expert guitar opens Expert drums, and back.
  const setPart = (id) => {
    if (id === part) return;
    const editing = isEditTab(project.workTab);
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
    // The song's sections in seconds, for what a part's own take doesn't
    // carry: shown on every part's editor.
    songSections,
    lyricTrack,
    lyrics,
  };
}
