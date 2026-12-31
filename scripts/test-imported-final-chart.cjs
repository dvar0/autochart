"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { writeChartText } = require("../shared/chartWriter.js");
const { sourceChartBeatGrid } = require("../engine/lib/chartTiming.mjs");
const library = require("../electron/libraryStore.cjs");
const { persistGeneratedTake } = require("../electron/generatedTake.cjs");

(async () => {
  const { inferFinalSlots, buildFinalChartVersion, finalTimingMismatchMessage } = await import("../src/services/finalChart.js");
  const { parseChart } = await import("../src/lib/chart/parseChart.js");
  const { playableVersionsFromRecord, readVersionsFromRecord, versionsForSave } = await import("../src/services/songLibrary.js");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "autochart-imported-final-"));
  const context = { userDataPath: root, projectsFolder: path.join(root, "projects") };
  try {
    for (const resolution of [192, 480, 960]) {
      const original = writeChartText([[resolution, 0, resolution]], {
        title: "Human chart", resolution, offset: -0.25, syncLines: ["0 = B 120000"], difficulty: "expert",
      }).text.replace("[Events]\n{\n}", '[Events]\n{\n  0 = E "section Intro"\n}') +
        `[HardSingle]\n{\n  ${resolution * 2} = N 1 0\n}\n[ExpertDoubleBass]\n{\n  0 = N 2 0\n}\n`;
      const imported = { id: "original", source: "imported-chart", chart: { text: original }, settings: { difficulty: "expert" } };
      const grid = sourceChartBeatGrid(original, { audioDuration: 5 });
      const generatedText = writeChartText([[resolution * 3, 3, 0]], {
        difficulty: "easy", resolution: grid.resolution, offset: grid.offset, syncLines: grid.syncLines,
      }).text;
      const generated = { id: "easy", source: "generated", settings: { difficulty: "easy" }, chart: { text: generatedText } };
      const versions = [imported, generated];
      // Take refreshes need only chart data. No audio file, browser storage, or
      // media bridge is available here, as on a chart-only save refresh.
      const playable = playableVersionsFromRecord({ id: "takes-only", schemaVersion: 2, versions });
      // A take whose chart can't be read never shows, but a save made from
      // what shows keeps it in song.json.
      if (resolution === 192) {
        const unreadable = { id: "unreadable", source: "generated", settings: { difficulty: "hard" }, chart: { text: 42 } };
        const split = readVersionsFromRecord({ id: "with-broken", schemaVersion: 2, versions: [...versions, unreadable] });
        assert.deepEqual(split.unplayable.map(version => version.id), ["unreadable"]);
        assert(!split.playable.some(version => version.id === "unreadable"));
        const saved = versionsForSave(split.playable.filter(version => version.id !== "easy"), split.unplayable);
        assert.deepEqual(saved.map(version => version.id), ["original", "unreadable"],
          "a removed take goes, the imported guitar takes aren't saved, the unreadable one stays");
        assert(saved.every(version => !("track" in version)));
      }
      // The imported chart plays whole, and as one guitar take per charted
      // difficulty, each playing its own.
      assert.deepEqual(playable.map(version => version.id), ["original", "guitar_imported_hard", "guitar_imported_expert", "easy"]);
      assert.equal(playable[0].track.notes[0].tick, resolution);
      assert.equal(playable[1].difficulty, "hard");
      assert.equal(playable[1].track.notes[0].tick, resolution * 2);
      assert.equal(playable[2].difficulty, "expert");
      assert.equal(playable[2].track.notes[0].tick, resolution);
      assert.equal(playable[3].difficulty, "easy");
      assert.equal(playable[3].track.notes.length, 1);
      const slots = inferFinalSlots(versions);
      assert.deepEqual(slots, { easy: "easy", medium: "", hard: "guitar_imported_hard", expert: "guitar_imported_expert" });
      // Older projects put the whole chart in each slot: those slots get that
      // difficulty's take, or nothing when the chart has none.
      const legacySlots = buildFinalChartVersion({ versions, slots: { easy: "easy", medium: "original", hard: "original", expert: "original" } }).slots;
      assert.deepEqual(legacySlots, slots);
      const final = buildFinalChartVersion({ versions, slots }).finalVersion;
      const parsed = parseChart(final.chart.text);
      assert.equal(parsed.song.name, "Human chart");
      assert.equal(parsed.song.resolution, resolution);
      assert.equal(parsed.song.offset, -0.25);
      assert.equal(parsed.tracks.expert.notes[0].tick, resolution);
      assert.equal(parsed.tracks.hard.notes[0].tick, resolution * 2);
      assert.equal(parsed.tracks.easy.notes[0].tick, resolution * 3);
      assert.match(final.chart.text, /section Intro/);
      assert.match(final.chart.text, /\[ExpertDoubleBass\]/);
      assert.throws(() => buildFinalChartVersion({ versions: [imported, {
        ...generated, chart: { text: generatedText.replace("Offset = -0.25", "Offset = 0") },
      }], slots }), /one shared beatmap/);
      // An imported chart with every [Song] value in quotes is on the same beat map.
      const quoted = original.replace(/^(\s*(?:Resolution|Offset) = )(.+)$/gm, '$1"$2"');
      assert.match(quoted, /Offset = "-0\.25"/);
      const quotedFinal = buildFinalChartVersion({ versions: [{ ...imported, chart: { text: quoted } }, generated], slots }).finalVersion;
      assert.equal(parseChart(quotedFinal.chart.text).song.offset, -0.25);
      assert.equal(parseChart(quotedFinal.chart.text).song.resolution, resolution);
      const { exportNotesFile: writeNotes } = await import("../shared/vocalsExport.js");
      const written = (text) => writeNotes(text, {}, 0, { midi: false }).data.match(/^\s*(?:Resolution|Offset) = .+$/gm);
      assert.deepEqual(written(quotedFinal.chart.text), written(final.chart.text), "the export writes them plain");
      const smoothed = (method) => ({ generation: { resolved: { timingSmoothing: { enabled: true, ...(method ? { method } : {}) } } } });
      assert.equal(finalTimingMismatchMessage({
        expert: { ...generated, source: "generated", settings: smoothed("") },
        easy: { ...generated, source: "generated", chart: { text: generatedText.replace("Offset = -0.25", "Offset = 0") }, settings: smoothed("line-fit") },
      }), "Expert was made with older timing, so it can't share a final chart with Easy. Generate Expert again to use them together.");

      const id = `imported_${resolution}`;
      await library.saveSong(context, { record: { id, source: "imported-chart", meta: {}, settings: {},
        chart: { text: original }, versions: [imported],
      } });
      const result = { status: "completed", jobId: `job_${resolution}`, chartText: generatedText };
      const saved = await persistGeneratedTake(context, id, result, { difficulty: "easy" });
      const record = await library.getSong(context, id);
      assert.deepEqual(record.arrangements[0].slots, { ...slots, easy: saved.savedVersion.id });
      buildFinalChartVersion({ versions: record.versions, slots: record.arrangements[0].slots });
      await persistGeneratedTake(context, id, result, { difficulty: "easy" });
      assert.equal((await library.getSong(context, id)).versions.length, 2, "completion remains idempotent");
    }
    const expert = writeChartText([[0, 0, 0]], { syncLines: ["0 = B 120000"] }).text;
    // Audio-only projects must not acquire a phantom imported version or slot.
    await library.saveSong(context, { record: { id: "audio", source: "generated", meta: {}, settings: {},
      chart: { text: expert }, versions: [{ id: "old", source: "generated", chart: { text: expert }, settings: { difficulty: "expert" } }],
    } });
    const audioSaved = await persistGeneratedTake(context, "audio", { status: "completed", jobId: "audio_take", chartText: expert }, { difficulty: "expert" });
    assert.equal((await library.getSong(context, "audio")).arrangements[0].slots.expert, audioSaved.savedVersion.id);
    // Legacy imports without versions must persist the imported version they assign.
    // It mustn't take the project's latest run settings: their lead-in would
    // move the imported chart on export.
    const latestRun = { generatorId: "x", sourceTransform: { key: "lead-in:2000", leadInSilenceMs: 2000 } };
    await library.saveSong(context, { record: { id: "legacy", source: "imported-chart", meta: {},
      settings: { difficulty: "expert", generation: latestRun }, chart: { text: expert } } });
    const easy = writeChartText([[0, 1, 0]], { difficulty: "easy", syncLines: ["0 = B 120000"] }).text;
    await persistGeneratedTake(context, "legacy", { status: "completed", jobId: "legacy_take", chartText: easy }, { difficulty: "easy" });
    const legacy = await library.getSong(context, "legacy");
    assert.equal(legacy.arrangements[0].slots.expert, "guitar_imported_expert");
    assert.ok(legacy.versions.some(version => version.source === "imported-chart"), "the imported chart its take comes from is saved");
    assert.ok(legacy.versions.every(version => !version.importedFrom), "imported guitar takes aren't saved");
    const legacyImported = legacy.versions.find(version => version.source === "imported-chart");
    assert.equal(legacyImported.settings.generation, undefined, "imported take must not carry the latest run's settings");
    assert.equal(legacyImported.settings.difficulty, "expert");
    {
      const { migrateRecord } = await import("../src/services/songSchema.js");
      const { versionLeadInMs } = await import("../shared/projectFile.js");
      const migrated = migrateRecord({ id: "unsaved", source: "imported-chart", chart: { text: expert },
        settings: { difficulty: "expert", generation: latestRun } });
      assert.equal(migrated.versions[0].settings.generation, undefined);
      assert.equal(versionLeadInMs(migrated.versions[0]), 0, "imported chart keeps its own timing");
      const onlyRun = migrateRecord({ id: "run", source: "generated", chart: { text: expert },
        settings: { difficulty: "expert", generation: latestRun } });
      assert.deepEqual(onlyRun.versions[0].settings.generation, latestRun, "a legacy run's only chart keeps its run settings");
    }
    for (const explicit of [false, true]) {
      const id = explicit ? "assigned" : "unassigned";
      await library.saveSong(context, { record: { id, source: "imported-chart", meta: {}, settings: {},
        chart: { text: expert }, versions: [{ id: "original", source: "imported-chart", chart: { text: expert } }],
        arrangements: explicit ? [{ id: "arr_final", slots: { expert: "original" } }] : [],
      } });
      const saved = await persistGeneratedTake(context, id, { status: "completed", jobId: id, chartText: expert }, { difficulty: "expert" });
      // A new take of a difficulty the imported chart has (a Library queue run)
      // keeps the imported one in the slot, saved or seeded.
      const after = await library.getSong(context, id);
      assert.equal(after.arrangements[0].slots.expert, "guitar_imported_expert", "the imported difficulty stays in its slot");
      assert.ok(after.versions.some((version) => version.id === saved.savedVersion.id), "the new take is saved");
      // A take asked for to be played takes the slot.
      const played = await persistGeneratedTake(context, id, { status: "completed", jobId: `${id}_played`, chartText: expert }, { difficulty: "expert", replaceFinal: true });
      assert.equal((await library.getSong(context, id)).arrangements[0].slots.expert, played.savedVersion.id);
    }
    // A drums or bass run keeps the song's other imported difficulties in
    // their slots; a difficulty whose section is empty isn't imported.
    {
      const withParts = expert + "[ExpertDrums]\n{\n  0 = N 0 0\n}\n[HardDrums]\n{\n  0 = N 1 0\n}\n" +
        "[ExpertDoubleBass]\n{\n}\n[HardDoubleBass]\n{\n  0 = N 2 0\n}\n";
      await library.saveSong(context, { record: { id: "parts", source: "imported-chart", meta: {}, settings: {},
        chart: { text: withParts }, versions: [{ id: "original", source: "imported-chart", chart: { text: withParts } }] } });
      const drumText = withParts.replace(/\[ExpertDrums\][^}]*}/, "[EasyDrums]\n{\n  0 = N 2 0\n}");
      const drums = await persistGeneratedTake(context, "parts", { status: "completed", jobId: "drums_easy", chartText: drumText }, { difficulty: "easy", part: "drums" });
      const bass = await persistGeneratedTake(context, "parts", { status: "completed", jobId: "bass_expert", chartText: withParts }, { difficulty: "expert", part: "bass" });
      const parts = (await library.getSong(context, "parts")).parts;
      assert.deepEqual(parts.drums.slots, { easy: drums.savedVersion.id, medium: "", hard: "drums_imported_hard", expert: "drums_imported_expert" });
      assert.deepEqual(parts.bass.slots, { easy: "", medium: "", hard: "bass_imported_hard", expert: bass.savedVersion.id }, "an empty Expert section leaves the slot to the new take");
    }
    // Guitar slots the user emptied stay empty: a new guitar take fills only
    // its own, and the final chart doesn't pick guitar again on its own.
    {
      const { finalSlotsFromRecord } = await import("../src/services/finalChart.js");
      const twoDifficulties = `${expert}[HardSingle]\n{\n  0 = N 1 0\n}\n`;
      const original = { id: "original", source: "imported-chart", chart: { text: twoDifficulties }, settings: { difficulty: "expert" } };
      const emptied = { easy: "", medium: "", hard: "", expert: "" };
      await library.saveSong(context, { record: { id: "emptied", source: "imported-chart", meta: {}, settings: {},
        chart: { text: twoDifficulties }, versions: [original], arrangements: [{ id: "arr_final", slots: emptied }] } });
      const easyTake = await persistGeneratedTake(context, "emptied", { status: "completed", jobId: "emptied_easy", chartText: easy }, { difficulty: "easy" });
      const after = await library.getSong(context, "emptied");
      assert.deepEqual(after.arrangements[0].slots, { ...emptied, easy: easyTake.savedVersion.id }, "a new take doesn't bring emptied imported difficulties back");
      assert.deepEqual(finalSlotsFromRecord({ arrangements: [{ id: "arr_final", slots: emptied }] }, [original]), emptied, "emptied guitar slots stay empty");
      assert.equal(finalSlotsFromRecord({}, [original]).expert, "guitar_imported_expert", "a song with no saved slots gets its imported difficulties");
      assert.equal(finalSlotsFromRecord({ arrangements: [{ id: "arr_final", slots: { expert: "gone" } }] }, [original]).expert, "guitar_imported_expert",
        "slots whose takes are all gone are picked again");
    }
    // Removing a drums, bass or vocals take hands its slots to another take of
    // the part, as on guitar, so the part doesn't drop out of the export.
    {
      const { partSlotsAfterRemoval } = await import("../src/pages/generate/partTakes.js");
      const emptied = { easy: "", medium: "", hard: "", expert: "" };
      const all = (id) => ({ easy: id, medium: id, hard: id, expert: id });
      const sung = { lines: [{ notes: [[0, 96, 60, "la"]] }] };
      const vocalsTake = (id, extra = {}) => ({ id, source: "generated", settings: { difficulty: "expert" }, vocals: sung, ...extra });
      const silent = vocalsTake("silent", { vocals: { lines: [{ notes: [] }] } });
      const after = (slots, ids, takes, part) => partSlotsAfterRemoval(slots, new Set(ids), takes, part);

      assert.deepEqual(after(all("v1"), ["v1"], [vocalsTake("v1"), silent, vocalsTake("v2")], "vocals"), all("v2"), "the other sung vocals take fills every slot");
      assert.deepEqual(after(all("v1"), ["v1"], [vocalsTake("v1"), silent], "vocals"), emptied, "a take with no sung notes fills none");
      const lyrics = { ...silent, id: "vocals_imported", source: "imported-chart" };
      assert.deepEqual(after(all("v1"), ["v1"], [lyrics, vocalsTake("v1"), silent, vocalsTake("v2")], "vocals"), all("v2"), "a sung take comes before the imported lyrics");
      assert.deepEqual(after(all("v1"), ["v1"], [lyrics, vocalsTake("v1"), silent], "vocals"), all("vocals_imported"), "else they fill the slots again");
      assert.deepEqual(after(all("v2"), ["v1"], [vocalsTake("v1"), vocalsTake("v2")], "vocals"), all("v2"), "removing a take outside the final chart changes nothing");
      assert.deepEqual(after(emptied, ["v1"], [vocalsTake("v1"), vocalsTake("v2")], "vocals"), emptied, "slots the user emptied stay empty");
      const editOf = (id, parent, updatedAt) => vocalsTake(id, { parentId: parent, updatedAt, meta: { edited: true, editedFromId: parent } });
      const edited = [vocalsTake("v0"), vocalsTake("v1"), editOf("old", "v1", 1), editOf("new", "v1", 2)];
      assert.deepEqual(after(all("v1"), ["v1"], edited, "vocals"), all("new"), "the newest edit of the take comes first");
      assert.deepEqual(after(all("new"), ["new"], edited, "vocals"), all("v1"), "a removed edit hands back to the take it came from");
      assert.deepEqual(after(all("v1"), ["v1", "new"], edited, "vocals"), all("old"), "a take removed with it can't fill the slot");

      const partTake = (id, difficulty, source = "generated") => ({ id, source, settings: { difficulty }, chart: { text: expert } });
      const drums = [partTake("drums_imported_hard", "hard", "imported-chart"), partTake("drums_imported_expert", "expert", "imported-chart"),
        partTake("d1", "expert"), partTake("d2", "expert"), partTake("d3", "easy")];
      const held = { easy: "", medium: "", hard: "drums_imported_hard", expert: "d1" };
      assert.deepEqual(after(held, ["d1"], drums, "drums"), { ...held, expert: "d2" }, "a drums slot goes to a take of its difficulty");
      assert.deepEqual(after(held, ["d1", "d2"], drums, "drums"), { ...held, expert: "drums_imported_expert" }, "else to the imported take");
      assert.deepEqual(after(held, ["drums_imported_hard"], drums, "drums"), { ...held, hard: "" }, "a take of another difficulty doesn't fill it");
      const moved = { easy: "", medium: "", hard: "d2", expert: "d1" };
      assert.deepEqual(after(moved, ["d1", "drums_imported_expert"], drums, "bass"), { ...moved, expert: "" }, "a take holds one slot at most");
    }
    // A vocals run that hears nothing keeps its take out of the slots; one
    // that hears singing fills them. A take's length is the audio the run heard.
    {
      await library.saveSong(context, { record: { id: "vocals", source: "audio", meta: {}, settings: {}, chart: { text: "" }, versions: [] } });
      const lines = (notes) => [{ id: "lead", notes, phrases: notes.length ? [[0, 400]] : [], percussion: [], star: [] }];
      const vocalsRun = (jobId, notes) => ({
        status: "completed", jobId, chartText: expert,
        report: { vocals: { format: 1, resolution: 192, offset: 0, sync: { bpms: [{ tick: 0, bpm: 120 }] }, lines: lines(notes) }, timing: { audioDuration: 42.5 } },
      });
      const silent = await persistGeneratedTake(context, "vocals", vocalsRun("vocals_silent", []), { difficulty: "expert", part: "vocals" });
      let saved = await library.getSong(context, "vocals");
      assert.equal(saved.parts.vocals.takes.length, 1, "the silent take is kept");
      assert.deepEqual(saved.parts.vocals.slots, { easy: "", medium: "", hard: "", expert: "" }, "but fills no slot");
      assert.equal(silent.savedVersion.meta.durationSec, 42.5, "a take's length comes from the run");
      assert.equal(saved.meta.durationSec, 42.5, "and gives the song its length");
      const sung = await persistGeneratedTake(context, "vocals", vocalsRun("vocals_sung", [[0, 96, 60, "la"]]), { difficulty: "expert", part: "vocals" });
      saved = await library.getSong(context, "vocals");
      assert.deepEqual(Object.values(saved.parts.vocals.slots), Array(4).fill(sung.savedVersion.id), "a take with notes fills every slot");

      // Imported .chart lyrics (no sung notes): a generated vocals take with
      // notes takes over the slots and ships as notes.mid; a silent run leaves
      // the imported lyrics alone; real imported vocals keep their slots.
      const { initialPartSlots } = await import("../src/services/runInput.js");
      const { exportedVocalsTake } = await import("../shared/partTracks.js");
      const { exportNotesFile } = await import("../shared/vocalsExport.js");
      const { readMidiVocals } = await import("../src/lib/chart/vocals.js");
      const lyricChart = expert.replace(
        "[Events]\n{\n}",
        '[Events]\n{\n  192 = E "phrase_start"\n  192 = E "lyric Hello"\n  384 = E "phrase_end"\n}',
      );
      const lyricVersion = { id: "original", source: "imported-chart", chart: { text: lyricChart }, settings: { difficulty: "expert" } };
      const allImported = { easy: "vocals_imported", medium: "vocals_imported", hard: "vocals_imported", expert: "vocals_imported" };

      // 1a. Lyrics-only .chart import (no parts.vocals.imported), seeded as
      // the project page and Library queue seed slots before a run.
      const lyricBase = { id: "vocals_lyrics_only", source: "imported-chart", meta: {}, settings: {}, chart: { text: lyricChart }, versions: [lyricVersion] };
      const seededLyrics = initialPartSlots(lyricBase, "vocals");
      assert.deepEqual(seededLyrics, allImported, "lyrics-only import seeds vocals_imported");
      await library.saveSong(context, { record: { ...lyricBase, parts: { vocals: { slots: seededLyrics } } } });
      const lyricsSung = await persistGeneratedTake(
        context, "vocals_lyrics_only", vocalsRun("vocals_lyrics_sung", [[192, 96, 60, "la"]]), { difficulty: "expert", part: "vocals" },
      );
      let afterLyrics = await library.getSong(context, "vocals_lyrics_only");
      assert.deepEqual(Object.values(afterLyrics.parts.vocals.slots), Array(4).fill(lyricsSung.savedVersion.id), "sung take replaces lyrics-only slots");
      assert.equal(exportedVocalsTake(afterLyrics)?.id, lyricsSung.savedVersion.id, "export picks the generated vocals take");
      const exportedSung = exportNotesFile(lyricChart, afterLyrics, 0);
      assert.equal(exportedSung.name, "notes.mid", "generated vocals export as notes.mid");
      assert.equal(exportedSung.sungVocals, true, "exported notes.mid carries sung vocals");
      assert.equal(readMidiVocals(exportedSung.data)?.lines?.[0]?.notes?.[0]?.[3], "la", "exported notes.mid contains the generated lyric");

      // Another generated vocals run leaves the first generated take in place.
      await persistGeneratedTake(
        context, "vocals_lyrics_only", vocalsRun("vocals_lyrics_second", [[192, 96, 62, "do"]]), { difficulty: "expert", part: "vocals" },
      );
      afterLyrics = await library.getSong(context, "vocals_lyrics_only");
      assert.deepEqual(Object.values(afterLyrics.parts.vocals.slots), Array(4).fill(lyricsSung.savedVersion.id), "a later run leaves a slotted generated take alone");

      // A song saved with a sung take but the imported lyrics still in its
      // slots gets its vocals into the final chart on the next run.
      await library.updateSong(context, "vocals_lyrics_only", (record) => ({
        record: { ...record, parts: { ...record.parts, vocals: { ...record.parts.vocals, slots: { ...allImported } } } },
      }));
      const lyricsThird = await persistGeneratedTake(
        context, "vocals_lyrics_only", vocalsRun("vocals_lyrics_third", [[192, 96, 64, "mi"]]), { difficulty: "expert", part: "vocals" },
      );
      afterLyrics = await library.getSong(context, "vocals_lyrics_only");
      assert.deepEqual(Object.values(afterLyrics.parts.vocals.slots), Array(4).fill(lyricsThird.savedVersion.id), "a new sung take replaces lyrics left in the slots");

      // 1b. Lyrics-only import with an empty parts.vocals.imported (no notes).
      const emptyImported = { format: 1, resolution: 192, offset: 0, sync: { bpms: [{ tick: 0, bpm: 120 }] }, lines: lines([]) };
      await library.saveSong(context, { record: {
        ...lyricBase, id: "vocals_empty_imported",
        parts: { vocals: { imported: emptyImported, slots: { ...allImported } } },
      } });
      const emptyTake = await persistGeneratedTake(
        context, "vocals_empty_imported", vocalsRun("vocals_empty_sung", [[192, 96, 60, "la"]]), { difficulty: "expert", part: "vocals" },
      );
      const afterEmpty = await library.getSong(context, "vocals_empty_imported");
      assert.deepEqual(Object.values(afterEmpty.parts.vocals.slots), Array(4).fill(emptyTake.savedVersion.id), "sung take replaces empty imported vocals");
      assert.equal(exportNotesFile(lyricChart, afterEmpty, 0).sungVocals, true, "export carries generated sung vocals");

      // 2. Imported vocals with real notes keep their slots unless replaceFinal.
      const realImported = { format: 1, resolution: 192, offset: 0, sync: { bpms: [{ tick: 0, bpm: 120 }] }, lines: lines([[192, 96, 65, "hi"]]) };
      const realBase = { id: "vocals_real_imported", source: "imported-chart", meta: {}, settings: {}, chart: { text: expert }, versions: [{ id: "original", source: "imported-chart", chart: { text: expert }, settings: { difficulty: "expert" } }], parts: { vocals: { imported: realImported } } };
      await library.saveSong(context, { record: { ...realBase, parts: { vocals: { imported: realImported, slots: initialPartSlots(realBase, "vocals") } } } });
      await persistGeneratedTake(
        context, "vocals_real_imported", vocalsRun("vocals_real_gen", [[192, 96, 60, "la"]]), { difficulty: "expert", part: "vocals" },
      );
      let afterReal = await library.getSong(context, "vocals_real_imported");
      assert.deepEqual(afterReal.parts.vocals.slots, allImported, "imported vocals with real notes keep their slots");
      assert.equal(exportedVocalsTake(afterReal)?.id, "vocals_imported", "export still uses imported vocals");
      assert.equal(readMidiVocals(exportNotesFile(expert, afterReal, 0).data)?.lines?.[0]?.notes?.[0]?.[3], "hi", "exported notes.mid keeps imported vocals");
      const replaced = await persistGeneratedTake(
        context, "vocals_real_imported", vocalsRun("vocals_real_replace", [[192, 96, 60, "new"]]), { difficulty: "expert", part: "vocals", replaceFinal: true },
      );
      afterReal = await library.getSong(context, "vocals_real_imported");
      assert.deepEqual(Object.values(afterReal.parts.vocals.slots), Array(4).fill(replaced.savedVersion.id), "replaceFinal overrides real imported vocals");

      // 3. A vocals run that heard no singing leaves lyrics-only slots intact,
      // and a later sung run still takes them over.
      await library.saveSong(context, { record: { ...lyricBase, id: "vocals_lyrics_silent", parts: { vocals: { slots: { ...allImported } } } } });
      await persistGeneratedTake(
        context, "vocals_lyrics_silent", vocalsRun("vocals_lyrics_none", []), { difficulty: "expert", part: "vocals" },
      );
      let afterSilent = await library.getSong(context, "vocals_lyrics_silent");
      assert.deepEqual(afterSilent.parts.vocals.slots, allImported, "silent run leaves imported lyrics in their slots");
      const exportedSilent = exportNotesFile(lyricChart, afterSilent, 0);
      assert.equal(exportedSilent.name, "notes.chart", "silent run keeps notes.chart export");
      assert.equal(exportedSilent.sungVocals, false);
      assert.match(exportedSilent.data, /lyric Hello/, "imported lyrics remain in exported chart");
      const recovered = await persistGeneratedTake(
        context, "vocals_lyrics_silent", vocalsRun("vocals_lyrics_after_silent", [[192, 96, 60, "la"]]), { difficulty: "expert", part: "vocals" },
      );
      afterSilent = await library.getSong(context, "vocals_lyrics_silent");
      assert.deepEqual(Object.values(afterSilent.parts.vocals.slots), Array(4).fill(recovered.savedVersion.id), "a sung run after a silent run still replaces lyrics-only slots");
    }
    // The final chart lists each track's lines in tick order (some charts put
    // solo markers before the notes, and YARG refuses those).
    {
      const { sortTrackLines } = require("../shared/chartWriter.js");
      const unordered = expert.replace("[ExpertSingle]\n{\n", '[ExpertSingle]\n{\n  192 = E solo\n  384 = E soloend\n');
      assert.notEqual(unordered, expert);
      const imported = { id: "unordered", source: "imported-chart", chart: { text: unordered }, settings: { difficulty: "expert" } };
      const { finalVersion } = buildFinalChartVersion({ versions: [imported], slots: { expert: "guitar_imported_expert" } });
      const ticks = (text) => text.split("[ExpertSingle]")[1].split("}")[0].split("\n").map((line) => line.match(/^\s*(\d+)\s*=/)?.[1]).filter(Boolean).map(Number);
      assert.ok(ticks(unordered).some((tick, k, all) => k && all[k - 1] > tick), "the fixture is out of order");
      assert.deepEqual(ticks(finalVersion.chart.text), [...ticks(unordered)].sort((a, b) => a - b), "the final chart's track is in tick order");
      assert.equal(sortTrackLines(expert), expert, "a chart in order is left as it is");
    }
    // The Library's project list carries no chart text, but still sees that an
    // older-timing take can't share a final chart with a new one.
    {
      const { migrateRecord } = await import("../src/services/songSchema.js");
      const { finalSlotsFromRecord, buildFinalSlotVersions, finalValidationMessage } = await import("../src/services/finalChart.js");
      const smoothed = (method) => ({ difficulty: "expert", generation: { resolved: { timingSmoothing: { enabled: true, ...(method ? { method } : {}) } } } });
      const hard = writeChartText([[0, 1, 0]], { difficulty: "hard", syncLines: ["0 = B 121000"] }).text;
      await library.saveSong(context, { record: { id: "mixed", source: "generated", meta: {}, settings: {}, chart: { text: expert },
        versions: [
          { id: "old", source: "generated", chart: { text: expert }, settings: smoothed("") },
          { id: "new", source: "generated", chart: { text: hard }, settings: { ...smoothed("line-fit"), difficulty: "hard" } },
        ],
        arrangements: [{ id: "arr_final", slots: { expert: "old", hard: "new" } }],
      } });
      const listed = migrateRecord((await library.listSongSummaries(context)).find((record) => record.id === "mixed"));
      assert(listed.versions.every((version) => !version.chart.text && version.chart.timingKey), "the list keeps timing keys, not charts");
      const slotVersions = buildFinalSlotVersions(finalSlotsFromRecord(listed, listed.versions), listed.versions);
      assert.equal(finalValidationMessage(slotVersions),
        "Expert was made with older timing, so it can't share a final chart with Hard. Generate Expert again to use them together.");
      const same = migrateRecord({ ...listed, versions: listed.versions.map((version) => ({ ...version, chart: { ...version.chart, timingKey: "k" } })) });
      assert.equal(finalValidationMessage(buildFinalSlotVersions(finalSlotsFromRecord(same, same.versions), same.versions)), "");
    }
    // The Library's listing leaves the charts, parts and stems out; what it shows must match the full project.
    {
      const { migrateRecord } = await import("../src/services/songSchema.js");
      const { finalSlotsFromRecord, buildFinalSlotVersions, finalValidationMessage } = await import("../src/services/finalChart.js");
      const { isGuitarTake, withImportedGuitarTakes } = await import("../shared/finalSlots.js");
      const { exportsWithoutGuitar, partFinalSlots, partTakeCount } = await import("../shared/partTracks.js");
      const { separatedStemSets } = await import("../shared/librarySummary.js");
      const { takeTitle } = await import("../src/pages/generate/takeNames.js");
      await library.saveSong(context, { record: { id: "stems", source: "generated", meta: {}, settings: {}, chart: { text: "" },
        versions: [{ id: "g", source: "generated", chart: { text: expert }, settings: { difficulty: "expert" } }],
        sourceArtifacts: { demucs: { items: [
          { id: "htdemucs", stems: { vocals: { path: "/x/vocals.ogg" } }, stemSets: { htdemucs_6s: {} } },
          { id: "padded", sourceVariantKey: "lead-in:2000", stemSets: { other: {} } },
        ] } },
      } });
      const view = (record) => {
        const versions = record.versions.filter((version) => version.id !== "final_chart");
        const slots = finalSlotsFromRecord(record, withImportedGuitarTakes(versions));
        const slotVersions = buildFinalSlotVersions(slots, versions);
        return {
          takes: withImportedGuitarTakes(record.versions).filter(isGuitarTake).length + partTakeCount(record),
          parts: partFinalSlots(record),
          withoutGuitar: exportsWithoutGuitar(record),
          slots,
          slotIds: Object.fromEntries(Object.entries(slotVersions).map(([difficulty, version]) => [difficulty, version?.id || ""])),
          issue: finalValidationMessage(slotVersions),
          stems: separatedStemSets(record),
          titles: withImportedGuitarTakes(versions).map((version) => takeTitle(version)),
          variants: versions.map((version) => [version.meta.sourceVariantKey, version.meta.leadInSilenceMs, version.meta.noteCount]),
        };
      };
      const listing = await library.listSongSummaries(context);
      assert(listing.length >= 8, "the listing has every project");
      for (const summary of listing) {
        assert(!summary.parts && !summary.sourceArtifacts, `${summary.id}: the listing leaves parts and stems out`);
        assert(summary.versions.every((version) => !version.chart?.text), `${summary.id}: the listing leaves the charts out`);
        // Listings, as before, read song.json alone, not the chart file beside it.
        const { text, ...chart } = (await library.getSong(context, summary.id)).chart || {};
        const full = migrateRecord({ ...(await library.getSong(context, summary.id)), chart });
        assert.deepEqual(view(migrateRecord(summary)), view(full), `${summary.id}: the listing reads as the project`);
      }
      assert.deepEqual(separatedStemSets(migrateRecord(listing.find((record) => record.id === "stems"))), ["htdemucs_6s", "htdemucs"]);
      await assert.rejects(library.saveSong(context, { record: migrateRecord(listing.find((record) => record.id === "parts")) }), /listing/);
      // Kept while song.json is unchanged, read again once it's saved.
      assert.deepEqual(await library.listSongSummaries(context), listing);
      await library.patchSong(context, { record: { id: "stems", meta: { title: "Renamed" } } });
      assert.equal((await library.listSongSummaries(context)).find((record) => record.id === "stems").meta.title, "Renamed");
      const art = await library.listSongSummaries(context, { coverUrl: (id, name, revision) => `${id}/${name}/${revision}` });
      assert(art.every((record) => !record.coverUrl), "no album art, no cover URL");
    }

    console.log("imported final chart: native timing, difficulty sections, saved slots, and legacy records passed");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
