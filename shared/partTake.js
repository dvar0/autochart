// A finished run saved in its song: shared by the desktop app's main process
// (electron/generatedTake.cjs) and the browser version (src/services/generation.js),
// which keeps its songs in the browser.
import { buildGeneratedVersion } from "./generatedVersion.js";
import { PART_INFO, hasChartSections, hasVocalNotes, importedSource, partSlotIds } from "./partTracks.js";

// The run's stems join the song's separations, so the next run reuses them.
export function withSeparation(sourceArtifacts = {}, result, now) {
  sourceArtifacts = sourceArtifacts || {};
  if (!result.sourceSeparation) return sourceArtifacts;
  const separation = result.sourceSeparation;
  const key = result.sourceTransform?.key || "lead-in:0";
  const id = key === "lead-in:0" || separation.id !== "demucs_default"
    ? separation.id : `demucs_default__${key.replace(/[^a-z0-9]+/gi, "_")}`;
  const artifact = { ...separation, id, engineId: separation.id, status: "ready", createdAt: now, updatedAt: now, sourceTransform: result.sourceTransform, sourceVariantKey: key };
  const demucs = sourceArtifacts.demucs || {};
  return { ...sourceArtifacts, demucs: {
    ...demucs,
    activeId: key === "lead-in:0" ? id : demucs.activeId || "demucs_default",
    activeBySourceVariant: { ...demucs.activeBySourceVariant, [key]: id },
    items: [artifact, ...(demucs.items || []).filter(item => item.id !== id)],
  } };
}

// The song's own length from a take: the audio the run heard, less the
// lead-in it was given.
export function songLengthOf(take) {
  const seconds = Number(take?.meta?.durationSec) || 0;
  return seconds > 0 ? Math.max(0, seconds - (Number(take.meta.leadInSilenceMs) || 0) / 1000) : 0;
}

// record.sections as the engine reported them: { list: [{ timeSec, name }],
// from (the section model's generator), timingKey }, times in seconds of the
// song's audio without any lead-in.
export function songSectionsOf(sections) {
  return {
    list: sections.list
      .filter((section) => Number.isFinite(Number(section?.timeSec)) && Number(section.timeSec) >= 0 && typeof section.name === "string")
      .map((section) => ({ timeSec: Number(section.timeSec), name: section.name.slice(0, 64) })),
    from: String(sections.from || ""),
    timingKey: String(sections.timingKey || ""),
  };
}

// Whether a drums, bass or vocals run should also write the song's sections:
// the song has none of its own yet, and no imported chart names any. Guitar
// runs never do (each guitar take keeps its own).
export function wantsSongSections(record, part) {
  return Boolean(PART_INFO[part]?.ownTakes) && Boolean(record) && !record.sections
    && !hasChartSections(importedSource(record)?.text);
}

// A drum, bass or vocals take (input.part) saved in that part of the song
// (record.parts[part]: takes and final slots), apart from the guitar takes. A
// vocals take keeps its pitched notes (the run's report.vocals) and, as one
// vocals chart serves every difficulty, fills the slots that are empty (when
// it has a note). Returns the take and the record's changed fields, or a null
// patch when the run's take is already saved.
export function partTakeUpdate(record, result, input = {}) {
  const partName = input.part;
  const part = record.parts?.[partName] || {};
  const takes = Array.isArray(part.takes) ? part.takes : [];
  const saved = takes.find(take => take.provenance?.jobId === result.jobId);
  if (saved) return { savedVersion: saved, patch: null };
  const difficulty = input.difficulty || result.generation?.resolved?.difficulty || "expert";
  let savedVersion = buildGeneratedVersion(result, null, {
    difficulty, generation: input.generation, sourceTransform: result.sourceTransform, part: partName,
  }, takes.length + 1, { id: `gen_${result.jobId.replaceAll("-", "")}`, name: typeof input.versionName === "string" ? input.versionName : undefined });
  if (partName === "vocals") {
    const vocals = result.report?.vocals;
    if (!vocals || !Array.isArray(vocals.lines)) throw new Error("The vocals run returned no vocals.");
    // A model that writes words says whether they came from pasted lyrics
    // and what language it heard.
    const words = result.report?.lyrics;
    savedVersion = { ...savedVersion, vocals, ...(words ? { words: { given: Boolean(words.given), language: String(words.language || "") } } : {}) };
  }
  // Drums and bass start from the slots the app shows: the saved ones, else
  // every difficulty the imported chart has, so a new take doesn't push
  // the song's other imported difficulties out.
  const slots = PART_INFO[partName].exported
    ? partSlotIds(record, partName)
    : { easy: "", medium: "", hard: "", expert: "", ...(part.slots || {}) };
  // A vocals run that heard no singing keeps its take but fills no slot.
  const fills = partName !== "vocals" || hasVocalNotes(savedVersion.vocals);
  // Imported lyrics with no sung notes don't hold a slot against one that has
  // them, or the new vocals would be left out of the export.
  const onlyLyrics = partName === "vocals" && !hasVocalNotes(part.imported);
  for (const slot of !fills ? [] : PART_INFO[partName].allSlots ? Object.keys(slots) : [difficulty]) {
    const free = input.replaceFinal || (onlyLyrics && slots[slot] === "vocals_imported");
    slots[slot] = (free ? "" : slots[slot]) || savedVersion.id;
  }
  const now = Date.now();
  return {
    savedVersion,
    patch: {
      updatedAt: now,
      status: record.status === "generating" ? "charted" : record.status,
      sourceArtifacts: withSeparation(record.sourceArtifacts, result, now),
      parts: { ...(record.parts || {}), [partName]: { ...part, takes: [...takes, savedVersion], slots } },
      ...(!record.meta?.durationSec && songLengthOf(savedVersion) ? { meta: { ...record.meta, durationSec: songLengthOf(savedVersion) } } : {}),
      // The song's own sections, from the run's sections pass.
      ...(!record.sections && Array.isArray(result.songSections?.list) ? { sections: songSectionsOf(result.songSections) } : {}),
    },
  };
}
