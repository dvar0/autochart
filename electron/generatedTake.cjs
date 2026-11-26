const libraryStore = require("./libraryStore.cjs");

// The run's stems join the song's separations, so the next run reuses them.
function withSeparation(sourceArtifacts = {}, result, now) {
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
function songLengthOf(take) {
  const seconds = Number(take?.meta?.durationSec) || 0;
  return seconds > 0 ? Math.max(0, seconds - (Number(take.meta.leadInSilenceMs) || 0) / 1000) : 0;
}

// Commit before replying to the renderer. A drum, bass or vocals take
// (input.part "drums", "bass" or "vocals") goes in that part of the song
// (record.parts[part]: takes and final slots), apart from the guitar takes. A
// vocals take keeps its pitched notes (the run's report.vocals) and, as one
// vocals chart serves every difficulty, fills the slots that are empty (when
// it has a note). A
// navigation, reload, or lost IPC listener cannot turn a successfully
// generated chart into an orphaned result.
async function persistGeneratedTake(context, projectId, result, input = {}) {
  if (result.status !== "completed" || !result.chartText) return result;
  if (typeof result.jobId !== "string" || !/^[a-zA-Z0-9_-]+$/.test(result.jobId)) {
    throw new Error("Completed generation must include a valid job id.");
  }
  const { buildGeneratedVersion } = await import("../shared/generatedVersion.js");
  const { importedFinalSlotSeed, importedGuitarSlots } = await import("../shared/finalSlots.js");
  const { PART_INFO, hasVocalNotes, partSlotIds } = await import("../shared/partTracks.js");
  let savedVersion;
  if (PART_INFO[input.part]?.ownTakes) {
    const partName = input.part;
    await libraryStore.updateSong(context, projectId, (record) => {
      const part = record.parts?.[partName] || {};
      const takes = Array.isArray(part.takes) ? part.takes : [];
      savedVersion = takes.find(take => take.provenance?.jobId === result.jobId);
      if (savedVersion) return null;
      const difficulty = input.difficulty || result.generation?.resolved?.difficulty || "expert";
      savedVersion = buildGeneratedVersion(result, null, {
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
      for (const slot of !fills ? [] : PART_INFO[partName].allSlots ? Object.keys(slots) : [difficulty]) {
        slots[slot] = (input.replaceFinal ? "" : slots[slot]) || savedVersion.id;
      }
      const now = Date.now();
      return { record: {
        ...record, updatedAt: now, status: record.status === "generating" ? "charted" : record.status,
        sourceArtifacts: withSeparation(record.sourceArtifacts, result, now),
        parts: { ...(record.parts || {}), [partName]: { ...part, takes: [...takes, savedVersion], slots } },
        ...(!record.meta?.durationSec && songLengthOf(savedVersion) ? { meta: { ...record.meta, durationSec: songLengthOf(savedVersion) } } : {}),
        // The song's own sections, from the run's sections pass.
        ...(!record.sections && Array.isArray(result.songSections?.list) ? { sections: songSectionsOf(result.songSections) } : {}),
      } };
    });
    return { ...result, savedVersion, savedProjectId: projectId };
  }
  await libraryStore.updateSong(context, projectId, (record) => {
    let versions = record.versions || [];
    if (record.source === "imported-chart" && record.chart?.text &&
        !versions.some(version => version.source === "imported-chart" && version.chart?.text)) {
      // The project's settings hold the latest run's; the imported chart keeps
      // only its difficulty (see importedVersionFromRecord in songSchema.js).
      versions = [{ id: "imported", name: "Imported Clone Hero", source: "imported-chart",
        status: "charted", chart: { text: record.chart.text },
        settings: { difficulty: record.settings?.difficulty || record.meta?.difficulty || "expert", model: "" },
      }, ...versions];
    }
    savedVersion = versions.find(version =>
      version.provenance?.jobId === result.jobId ||
      (result.provenance?.jobPath && version.provenance?.jobPath === result.provenance.jobPath)
    );
    if (savedVersion) return null;
    const count = versions.filter(version => version.source === "generated").length + 1;
    const base = versions.find(version => version.id === input.parentVersionId) || versions[0];
    const difficulty = input.difficulty || result.generation?.resolved?.difficulty || "expert";
    savedVersion = buildGeneratedVersion(result, base, {
      difficulty, generation: input.generation,
      sourceTransform: result.sourceTransform,
    }, count, { id: `gen_${result.jobId.replaceAll("-", "")}`, name: typeof input.versionName === "string" ? input.versionName : undefined });
    const now = Date.now();
    const arrangements = [...(record.arrangements || [])];
    const finalIndex = arrangements.findIndex(item => item.id === "arr_final");
    const final = arrangements[finalIndex] || {
      id: "arr_final", name: "Final Chart", kind: "difficulty-slots", createdAt: now,
      slots: { easy: "", medium: "", hard: "", expert: "" },
    };
    // A song whose final chart was never set gets the difficulties the
    // imported chart already ships (Expert-only songs are the norm), so the
    // final chart keeps them next to the generated take. Once it is set, a
    // slot the user emptied stays empty. The renderer may have reloaded or
    // navigated away by the time we commit.
    const slots = finalIndex < 0
      ? importedFinalSlotSeed(versions)
      : { easy: "", medium: "", hard: "", expert: "", ...importedGuitarSlots(final.slots || {}, versions) };
    // A take from the queue was asked for to be played, so it becomes the final
    // chart's; the take it replaces stays in the project. Otherwise what the
    // slot holds (an imported difficulty too) stays.
    slots[difficulty] = (input.replaceFinal ? "" : slots[difficulty]) || savedVersion.id;
    const nextFinal = { ...final, slots, status: "ready", updatedAt: now, difficulties: Object.keys(slots).filter(key => slots[key]) };
    if (finalIndex < 0) arrangements.push(nextFinal);
    else arrangements[finalIndex] = nextFinal;
    const sourceArtifacts = withSeparation(record.sourceArtifacts, result, now);
    return { record: {
      ...record, updatedAt: now, status: "charted",
      versions: [...versions, savedVersion], arrangements, sourceArtifacts,
      settings: {
        ...record.settings, difficulty,
        generation: input.generation || savedVersion.settings.generation,
        ...(result.sourceTransform ? { sourceTransform: result.sourceTransform } : {}),
        ...(result.sourceSeparation ? { demucsSeparation: result.sourceSeparation } : {}),
        activeVersionId: savedVersion.id,
      },
      ...(!record.chart?.text ? {
        chart: { text: result.chartText },
        meta: { ...record.meta, noteCount: savedVersion.meta.noteCount, durationSec: songLengthOf(savedVersion), availableDifficulties: [difficulty] },
      } : !record.meta?.durationSec && songLengthOf(savedVersion) ? {
        meta: { ...record.meta, durationSec: songLengthOf(savedVersion) },
      } : {}),
    } };
  });
  return { ...result, savedVersion, savedProjectId: projectId };
}

// record.sections as the engine reported them: { list: [{ timeSec, name }],
// from (the section model's generator), timingKey }, times in seconds of the
// song's audio without any lead-in.
function songSectionsOf(sections) {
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
async function songSectionsWanted(context, projectId, input = {}) {
  const { PART_INFO, hasChartSections, importedSource } = await import("../shared/partTracks.js");
  if (!PART_INFO[input.part]?.ownTakes) return false;
  try {
    const record = await libraryStore.getSong(context, projectId);
    return Boolean(record) && !record.sections && !hasChartSections(importedSource(record)?.text);
  } catch {
    return false;
  }
}

module.exports = { persistGeneratedTake, songSectionsWanted };
