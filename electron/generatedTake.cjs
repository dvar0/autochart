const libraryStore = require("./libraryStore.cjs");

// Commit before replying to the renderer. A drum, bass or vocals take
// (input.part "drums", "bass" or "vocals") goes in that part of the song
// (shared/partTake.js), apart from the guitar takes. A navigation, reload, or
// lost IPC listener cannot turn a successfully generated chart into an
// orphaned result.
async function persistGeneratedTake(context, projectId, result, input = {}) {
  if (result.status !== "completed" || !result.chartText) return result;
  if (typeof result.jobId !== "string" || !/^[a-zA-Z0-9_-]+$/.test(result.jobId)) {
    throw new Error("Completed generation must include a valid job id.");
  }
  const { buildGeneratedVersion } = await import("../shared/generatedVersion.js");
  const { importedFinalSlotSeed, importedGuitarSlots } = await import("../shared/finalSlots.js");
  const { PART_INFO } = await import("../shared/partTracks.js");
  const { partTakeUpdate, songLengthOf, withSeparation } = await import("../shared/partTake.js");
  let savedVersion;
  if (PART_INFO[input.part]?.ownTakes) {
    await libraryStore.updateSong(context, projectId, (record) => {
      const update = partTakeUpdate(record, result, input);
      savedVersion = update.savedVersion;
      return update.patch ? { record: { ...record, ...update.patch } } : null;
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

// Whether a drums, bass or vocals run should also write the song's sections
// (shared/partTake.js wantsSongSections).
async function songSectionsWanted(context, projectId, input = {}) {
  const { wantsSongSections } = await import("../shared/partTake.js");
  try {
    return wantsSongSections(await libraryStore.getSong(context, projectId), input.part);
  } catch {
    return false;
  }
}

module.exports = { persistGeneratedTake, songSectionsWanted };
