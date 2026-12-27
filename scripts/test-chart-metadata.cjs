"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { writeChartText } = require("../shared/chartWriter.js");
const library = require("../electron/libraryStore.cjs");

(async () => {
  const { chartSongMetadata, chartProvenance, exportChartMetadata } = await import("../shared/chartProvenance.js");
  const { buildGeneratedVersion } = await import("../shared/generatedVersion.js");
  const { buildFinalChartVersion } = await import("../src/services/finalChart.js");
  const { makeEditedVersion } = await import("../src/pages/generate/edit/chartEditor.js");
  const { createSongFromImport, migrateRecord } = await import("../src/services/songSchema.js");
  const { importSongFolder } = await import("../src/services/songImport.js");
  const { parseChart } = await import("../src/lib/chart/parseChart.js");
  const { parseRichText, plainText } = await import("../src/lib/richText.js");
  const coloredCharter = "<color=#FFDE2B>R</color><color=#2748FE>I</color><b>x</b>";
  assert.equal(plainText(coloredCharter), "RIx");
  assert.deepEqual(parseRichText(coloredCharter).map((run) => [run.text, run.color, run.b]), [["R", "#FFDE2B", false], ["I", "#2748FE", false], ["x", null, true]]);
  assert.equal(plainText("<#f00>red</color> <size=120%>big</size>"), "red big");
  assert.equal(plainText("<3 Name <Team>"), "<3 Name <Team>", "unknown tags stay as text");
  assert.equal(parseRichText("<color=bogus>x</color>")[0].color, null);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "autochart-metadata-"));
  try {
    const context = { userDataPath: root, projectsFolder: path.join(root, "projects") };
    const baseText = writeChartText([[192, 0, 96], [384, 2, 0], [384, 5, 0]], {
      title: 'Song } "quoted"', charter: "Human Author", genre: "Rock", syncLines: ["0 = B 120000"],
    }).text;
    const human = { id: "human", source: "imported-chart", settings: { difficulty: "expert" }, chart: { text: baseText } };
    const generated = buildGeneratedVersion({
      chartText: baseText.replaceAll("ExpertSingle", "EasySingle").replace('Genre = "Rock"', 'Genre = "AI"'),
      generatorId: "autochart.fretformer.v1-onnx",
    }, null, { difficulty: "easy" });
    assert.equal(chartSongMetadata(generated.chart.text).charter, "Autochart");
    assert.equal(chartSongMetadata(generated.chart.text).genre, undefined, "legacy AI genre is removed");
    assert.equal(chartSongMetadata(generated.chart.text).name, 'Song } "quoted"');
    const editedHuman = makeEditedVersion(human, baseText, "Human edit");
    const editedGenerated = makeEditedVersion(generated, generated.chart.text, "AI edit");
    assert.deepEqual(chartProvenance(editedHuman).generatedDifficulties, []);
    assert.deepEqual(chartProvenance(editedGenerated).generatedDifficulties, ["easy"]);
    const mixed = buildFinalChartVersion({ versions: [human, generated], slots: { expert: human.id, easy: generated.id } }).finalVersion;
    const handmadeFinal = buildFinalChartVersion({ versions: [editedHuman], slots: { expert: editedHuman.id } }).finalVersion;
    assert.deepEqual(chartProvenance(mixed).generatedDifficulties, ["easy"]);
    assert.deepEqual(chartProvenance(handmadeFinal).generatedDifficulties, []);
    const legacyMixed = structuredClone(mixed);
    delete legacyMixed.meta.chartProvenance;
    assert.deepEqual(chartProvenance(legacyMixed, [human, generated]).generatedDifficulties, ["easy"]);

    for (const [id, version, expectedCredit, generatedDifficulties] of [
      ["generated", generated, "Autochart", "easy"],
      ["edited", editedGenerated, "Autochart", "easy"],
      ["mixed", mixed, "Human Author; Autochart", "easy"],
      ["human", human, "Human Author", ""],
      ["human_final", handmadeFinal, "Human Author", ""],
    ]) {
      const record = migrateRecord({
        id, source: id === "generated" ? "generated" : "imported-chart",
        meta: { title: 'Song } "quoted"', charter: "Human Author", genre: "Progressive Rock" },
        versions: [version], settings: { activeVersionId: version.id }, chart: version.chart,
        assets: { audio: "song.ogg" },
      });
      assert.equal(record.meta.genre, "Progressive Rock");
      await library.saveSong(context, { record: { ...record, assets: {} } });
      // Export copies existing Ogg assets without transcoding. Audio bytes are
      // irrelevant to this metadata/round-trip regression.
      await fs.writeFile(path.join(context.projectsFolder, id, "song.ogg"), "OggS");
      await library.saveSong(context, { record });
      const dest = path.join(root, "exports", id);
      await library.exportSongToFolder(context, id, dest, { versionId: version.id });
      const ini = await fs.readFile(path.join(dest, "song.ini"), "utf8");
      const chart = await fs.readFile(path.join(dest, "notes.chart"), "utf8");
      const header = chartSongMetadata(chart);
      assert.equal(header.charter, expectedCredit);
      assert.equal(header.genre, "Progressive Rock");
      assert.ok(ini.includes(`charter = ${expectedCredit}\n`));
      assert.match(ini, /genre = Progressive Rock/);
      assert.equal(header.autochart_generated_difficulties || "", generatedDifficulties);
      assert.equal(ini.includes("autochart_ai_generated = true"), Boolean(generatedDifficulties));
      assert.deepEqual(parseChart(chart).tracks, parseChart(version.chart.text).tracks, "metadata must not change notes");
      assert.deepEqual(parseChart(chart).sync, parseChart(version.chart.text).sync, "metadata must not change timing");
      const imported = await importSongFolder([
        new File([chart], "notes.chart"), new File([ini], "song.ini"), new File(["OggS"], "song.ogg"),
      ]);
      const reimported = migrateRecord(createSongFromImport(imported));
      assert.equal(reimported.meta.genre, "Progressive Rock");
      const roundTrip = exportChartMetadata(reimported.versions[0], reimported.meta);
      assert.equal(roundTrip.meta.autochart_generated_difficulties, generatedDifficulties);
      assert.equal(roundTrip.meta.charter, expectedCredit);
    }
    // The song's mix, not its preview clip or a stem, is the project's audio.
    // Folders with several standard stems are mixed (covered in detail by
    // test:multitrack-import); these cases keep single-file fallbacks.
    for (const [names, expected] of [
      [["preview.ogg", "song.opus"], "song.opus"],
      [["bass.ogg", "crowd.ogg"], "bass.ogg"],
      [["preview.mp3", "Some Song.flac"], "Some Song.flac"],
      [["drums_1.ogg", "preview.ogg"], "drums_1.ogg"],
    ]) {
      const picked = await importSongFolder([new File([generated.chart.text], "notes.chart"),
        ...names.map((name) => new File(["OggS"], name))]);
      assert.equal(picked.audioBlob.name, expected, names.join(", "));
    }
    // An empty section isn't a charted difficulty.
    const emptyExpert = "[Song]\n{\n  Resolution = 192\n}\n[SyncTrack]\n{\n  0 = B 120000\n}\n" +
      "[ExpertSingle]\n{\n}\n[HardSingle]\n{\n  192 = N 1 0\n}\n";
    const hardOnly = await importSongFolder([new File([emptyExpert], "notes.chart"), new File(["OggS"], "song.ogg")]);
    assert.equal(hardOnly.meta.difficulty, "hard");
    assert.deepEqual(hardOnly.meta.availableDifficulties, ["hard"]);
    assert.ok(hardOnly.track.notes.length > 0);

    // A chart of drums and bass with no guitar: the song opens on an empty
    // guitar part, exports its parts, and its export round-trips.
    const { exportsWithoutGuitar } = await import("../shared/partTracks.js");
    const { isGuitarTake } = await import("../shared/finalSlots.js");
    const { playableVersionsFromRecord } = await import("../src/services/songLibrary.js");
    const { openingPartFor } = await import("../src/pages/generate/partTakes.js");
    const noGuitarChart = "[Song]\n{\n  Name = \"No Guitar Here\"\n  Artist = \"Autochart\"\n  Charter = \"Human Author\"\n  Resolution = 192\n}\n" +
      "[SyncTrack]\n{\n  0 = B 120000\n}\n[Events]\n{\n  0 = E \"section Intro\"\n}\n" +
      "[ExpertDrums]\n{\n  0 = N 0 0\n  192 = N 1 0\n}\n[HardDrums]\n{\n  96 = N 1 0\n}\n" +
      "[ExpertDoubleBass]\n{\n  0 = N 2 192\n}\n";
    const noGuitar = await importSongFolder([new File([noGuitarChart], "notes.chart"), new File(["OggS"], "song.ogg")]);
    assert.equal(noGuitar.track.notes.length, 0, "no-guitar: the guitar track is empty, not missing");
    assert.equal(noGuitar.track.tempoMap.segments.length, 1, "no-guitar: the empty guitar track keeps the tempo map");
    assert.deepEqual(noGuitar.meta.availableDifficulties, [], "no-guitar: no guitar difficulties are claimed");
    assert.ok(noGuitar.meta.durationSec > 0, "no-guitar: the song still has a length");
    const noGuitarRecord = migrateRecord(createSongFromImport(noGuitar));
    assert.ok(exportsWithoutGuitar(noGuitarRecord), "no-guitar: its parts can export");
    assert.equal(noGuitarRecord.parts.drums, undefined, "no-guitar: imported drums take no saved slots");
    const playableNoGuitar = playableVersionsFromRecord(noGuitarRecord);
    assert.deepEqual(playableNoGuitar.map((version) => version.id), ["imported"], "no-guitar: its chart stays with the song");
    assert.equal(playableNoGuitar[0].track.notes.length, 0, "no-guitar: the chart's guitar track is empty");
    assert.equal(isGuitarTake(playableNoGuitar[0]), false, "no-guitar: the imported chart is not a guitar take");
    assert.equal(openingPartFor(noGuitarRecord.versions, noGuitarRecord.parts), "drums", "no-guitar: the song opens on the part that has a take");
    assert.throws(() => buildFinalChartVersion({ versions: noGuitarRecord.versions, slots: {} }),
      /Assign at least one difficulty/, "no-guitar: without its parts there is no final chart");
    const noGuitarFinal = buildFinalChartVersion({
      versions: noGuitarRecord.versions,
      slots: {},
      partSlotsFilled: exportsWithoutGuitar(noGuitarRecord),
    }).finalVersion;
    assert.equal(Object.keys(parseChart(noGuitarFinal.chart.text).tracks).length, 0, "no-guitar: the final chart ships no guitar");
    {
      const id = "no-guitar";
      // The final chart is stored as a take, as ensureFinalVersionSaved does.
      const withFinal = {
        ...noGuitarRecord,
        id,
        versions: [...noGuitarRecord.versions, noGuitarFinal],
        settings: { ...noGuitarRecord.settings, activeVersionId: noGuitarFinal.id },
        assets: { ...noGuitarRecord.assets, audio: "song.ogg" },
      };
      await library.saveSong(context, { record: { ...withFinal, assets: {} } });
      await fs.writeFile(path.join(context.projectsFolder, id, "song.ogg"), "OggS");
      await library.saveSong(context, { record: withFinal });
      const dest = path.join(root, "exports", id);
      await library.exportSongToFolder(context, id, dest, { versionId: noGuitarFinal.id });
      const out = parseChart(await fs.readFile(path.join(dest, "notes.chart"), "utf8"));
      assert.equal(Object.keys(out.tracks).length, 0, "no-guitar: the export has no guitar part");
      assert.deepEqual(out.drumTracks.expert.notes.map((note) => note.tick), [0, 192], "no-guitar: expert drums survive the export");
      assert.equal(out.drumTracks.hard.notes.length, 1, "no-guitar: hard drums survive the export");
      assert.equal(out.bassTracks.expert.notes.length, 1, "no-guitar: bass survives the export");
      assert.match(await fs.readFile(path.join(dest, "song.ini"), "utf8"), /charter = Human Author/, "no-guitar: the charter stays");
      const reopened = await importSongFolder([
        new File([await fs.readFile(path.join(dest, "notes.chart"))], "notes.chart"),
        new File([await fs.readFile(path.join(dest, "song.ini"))], "song.ini"),
        new File(["OggS"], "song.ogg"),
        new File([await fs.readFile(path.join(dest, "autochart.json"))], "autochart.json"),
      ]);
      const reopenedRecord = migrateRecord(createSongFromImport(reopened));
      assert.ok(exportsWithoutGuitar(reopenedRecord), "no-guitar: the project file brings its parts back");
      assert.deepEqual(
        parseChart(reopened.chartText).drumTracks.expert.notes.map((note) => note.tick),
        [0, 192],
        "no-guitar: the re-imported chart keeps its drums"
      );
      assert.equal(playableVersionsFromRecord(reopenedRecord)[0].track.notes.length, 0, "no-guitar: still an empty guitar track after the round trip");
      assert.equal(isGuitarTake(playableVersionsFromRecord(reopenedRecord)[0]), false, "no-guitar: still not a guitar take after the round trip");
    }

    // The imported chart cannot fill a guitar slot. Clearing the part slots
    // closes the export; filling one opens it, including from a library
    // summary that only kept hasText.
    {
      const blocked = buildFinalChartVersion({
        versions: noGuitarRecord.versions,
        slots: { expert: "imported", hard: "imported", medium: "imported", easy: "imported" },
        partSlotsFilled: true,
      });
      assert.deepEqual(
        Object.values(blocked.slots).filter(Boolean),
        [],
        "no-guitar: slotting the imported chart does not stick"
      );
      assert.ok(parseChart(blocked.finalVersion.chart.text).drumTracks.expert.notes.length, "no-guitar: the chart is still the base its parts export on");
      const emptySlots = { easy: "", medium: "", hard: "", expert: "" };
      const unassigned = {
        ...noGuitarRecord,
        parts: {
          drums: { slots: emptySlots, removed: [] },
          bass: { slots: emptySlots, removed: [] },
        },
      };
      assert.equal(exportsWithoutGuitar(unassigned), false, "no-guitar: unassigning every slot closes the export");
      const drumTake = { id: "drum-gen", source: "generated", chart: { text: "[ExpertDrums]\n{\n  0 = N 0 0\n}\n" } };
      const assigned = {
        ...noGuitarRecord,
        parts: { drums: { takes: [drumTake], slots: { ...emptySlots, expert: drumTake.id }, removed: ["drums_imported_expert", "drums_imported_hard"] } },
      };
      assert.equal(exportsWithoutGuitar(assigned), true, "no-guitar: assigning a take opens the export without reloading");
      assert.equal(openingPartFor(noGuitarRecord.versions, {
        drums: { removed: ["drums_imported_expert", "drums_imported_hard"] },
      }), "bass", "no-guitar: a removed drums import is not a take, so the song opens on bass");
      assert.equal(openingPartFor(noGuitarRecord.versions, {
        drums: { removed: ["drums_imported_expert", "drums_imported_hard"], takes: [drumTake] },
      }), "drums", "no-guitar: a generated drums take is a take the song opens on");
      assert.equal(openingPartFor(noGuitarRecord.versions, {
        drums: { removed: ["drums_imported_expert", "drums_imported_hard"] },
        bass: { removed: ["bass_imported_expert"] },
        vocals: { takes: [{ id: "vox" }] },
      }), "vocals", "no-guitar: with the other parts removed, a vocals take opens the song");
      assert.equal(openingPartFor(noGuitarRecord.versions, {
        drums: { removed: ["drums_imported_expert", "drums_imported_hard"] },
        bass: { removed: ["bass_imported_expert"] },
      }), "guitar", "no-guitar: with no take left, the song opens on guitar");
      const summary = {
        chart: { file: "notes.chart" },
        versions: [{ id: "take-1", source: "generated", chart: { hasText: true } }],
        parts: assigned.parts,
      };
      assert.equal(isGuitarTake(summary.versions[0]), true, "hasText: a generated take still counts");
      assert.equal(isGuitarTake(playableNoGuitar[0]), false, "hasText: the no-guitar import still does not");
      assert.equal(exportsWithoutGuitar(summary), true, "hasText: a library summary exports on its filled part slots");
      assert.equal(exportsWithoutGuitar({ ...summary, parts: { drums: { ...assigned.parts.drums, slots: emptySlots } } }), false, "hasText: empty slots close it");
      assert.equal(openingPartFor(migrateRecord(createSongFromImport(hardOnly)).versions, { drums: { takes: [drumTake] } }), "guitar", "a chart with guitar notes opens on guitar");
    }

    // A notes.mid with only vocals takes its length from the last sung note.
    // A part whose notes sit at tick 0 falls through to the audio's own length.
    {
      const vlq = (value) => {
        const bytes = [value & 0x7f];
        for (let rest = value >> 7; rest > 0; rest >>= 7) bytes.unshift((rest & 0x7f) | 0x80);
        return bytes;
      };
      const track = (events) => {
        const body = [];
        let last = 0;
        for (const event of events) {
          body.push(...vlq(event.tick - last));
          last = event.tick;
          body.push(...event.bytes);
        }
        body.push(0, 0xff, 0x2f, 0);
        return Buffer.concat([
          Buffer.from("MTrk"),
          Buffer.from([(body.length >>> 24) & 255, (body.length >>> 16) & 255, (body.length >>> 8) & 255, body.length & 255]),
          Buffer.from(body),
        ]);
      };
      const name = Buffer.from("PART VOCALS");
      const midi = Buffer.concat([
        Buffer.from([0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 1, 0, 2, 1, 0xe0]),
        track([{ tick: 0, bytes: [0xff, 0x51, 3, 0x07, 0xa1, 0x20] }]),
        track([
          { tick: 0, bytes: [0xff, 0x03, name.length, ...name] },
          { tick: 0, bytes: [0xff, 0x05, 2, 0x6c, 0x61] },
          { tick: 0, bytes: [0x90, 60, 100] },
          { tick: 960, bytes: [0x80, 60, 0] },
        ]),
      ]);
      const vocalsOnly = await importSongFolder([
        new File([midi], "notes.mid"),
        new File(["[song]\nname = Vox\nartist = Autochart"], "song.ini"),
        new File(["OggS"], "song.ogg"),
      ]);
      assert.ok(Math.abs(vocalsOnly.meta.durationSec - 1) < 0.02, "vocals-only: the last sung note is the song's length");
      const rate = 8000;
      const pcm = Buffer.alloc(rate * 2);
      const header = Buffer.alloc(44);
      header.write("RIFF", 0);
      header.writeUInt32LE(36 + pcm.length, 4);
      header.write("WAVE", 8);
      header.write("fmt ", 12);
      header.writeUInt32LE(16, 16);
      header.writeUInt16LE(1, 20);
      header.writeUInt16LE(1, 22);
      header.writeUInt32LE(rate, 24);
      header.writeUInt32LE(rate * 2, 28);
      header.writeUInt16LE(2, 32);
      header.writeUInt16LE(16, 34);
      header.write("data", 36);
      header.writeUInt32LE(pcm.length, 40);
      const tickZero = "[Song]\n{\n  Resolution = 192\n}\n[SyncTrack]\n{\n  0 = B 120000\n}\n[ExpertDrums]\n{\n  0 = N 0 0\n}\n";
      const fromAudio = await importSongFolder([
        new File([tickZero], "notes.chart"),
        new File([Buffer.concat([header, pcm])], "song.wav"),
      ]);
      assert.ok(Math.abs(fromAudio.meta.durationSec - 1) < 0.02, "a chart with no timed notes uses the audio's length");
    }

    // A project made from audio with only part takes exports: the final
    // chart is built on the slotted part take, bare of its tracks, with the
    // song's own sections; guitar takes keep theirs, Expert's first.
    {
      const { exportsWithoutGuitar, bareChart, chartSectionList, sectionTicksOn, songSectionList } = await import("../shared/partTracks.js");
      const { audioLeadInMs, buildProjectFile, restoreProject, versionLeadInMs } = await import("../shared/projectFile.js");
      const emptySlots = { easy: "", medium: "", hard: "", expert: "" };
      const songSections = { list: [{ timeSec: 1, name: "Intro 1" }, { timeSec: 2, name: "Verse 1" }], from: "guitar-model", timingKey: "key" };
      const drumChart = writeChartText([[0, 0, 0], [192, 1, 0], [384, 2, 0]], { syncLines: ["0 = B 120000"], track: "ExpertDrums" }).text;
      const drumTake = {
        id: "drum-gen", name: "Take 1", source: "generated", status: "charted", chart: { text: drumChart },
        settings: { difficulty: "expert" },
        meta: { generatorId: "autochart.fretformer.v3-drums-onnx", durationSec: 4, leadInSilenceMs: 0, sourceVariantKey: "lead-in:0" },
      };
      const vocals = {
        format: "autochart-vocals-v1", source: "model", resolution: 192, offset: 0,
        sync: { bpms: [{ tick: 0, bpm: 120 }], timeSignatures: [{ tick: 0, numerator: 4, denominator: 4 }] },
        lines: [{ id: "lead", notes: [[384, 192, 60, "la"], [768, 192, 62, "lo"]], phrases: [[384, 600]], percussion: [], star: [] }],
      };
      const vocalTake = {
        id: "vox-edit", name: "Edit 1", source: "generated", status: "charted", vocals,
        settings: { difficulty: "expert" }, meta: { edited: true, durationSec: 4, leadInSilenceMs: 0 },
      };
      const audioProject = (id, parts) => migrateRecord({
        id, source: "audio", status: "charted", meta: { title: "Parts Only", artist: "Autochart", durationSec: 4 },
        chart: { text: "" }, versions: [], parts, sections: songSections,
      });

      const drumsOnly = audioProject("drums-only", { drums: { takes: [drumTake], slots: { ...emptySlots, expert: drumTake.id } } });
      assert.ok(exportsWithoutGuitar(drumsOnly), "drums-only: a generated drums take exports with no chart on the song");
      const drumsFinal = buildFinalChartVersion({ versions: drumsOnly.versions, slots: {}, partSlotsFilled: true, song: drumsOnly }).finalVersion;
      assert.doesNotMatch(drumsFinal.chart.text, /\[ExpertDrums\]/, "drums-only: the base keeps none of the take's tracks");
      assert.match(drumsFinal.chart.text, /384 = E "section Intro 1"/, "drums-only: the song's sections go in on the base's beat map");
      assert.match(drumsFinal.chart.text, /768 = E "section Verse 1"/);
      assert.equal(drumsFinal.meta.durationSec, 4, "drums-only: the final chart keeps the base take's length");
      assert.equal(drumsFinal.meta.sourceVariantKey, "lead-in:0");
      {
        const id = drumsOnly.id;
        const final = { ...drumsOnly, versions: [drumsFinal], settings: { ...drumsOnly.settings, activeVersionId: drumsFinal.id }, assets: { audio: "song.ogg" } };
        await library.saveSong(context, { record: { ...final, assets: {} } });
        await fs.writeFile(path.join(context.projectsFolder, id, "song.ogg"), "OggS");
        await library.saveSong(context, { record: final });
        const dest = path.join(root, "exports", id);
        await library.exportSongToFolder(context, id, dest, { versionId: drumsFinal.id });
        const text = await fs.readFile(path.join(dest, "notes.chart"), "utf8");
        const out = parseChart(text);
        assert.equal(Object.keys(out.tracks).length, 0, "drums-only: no guitar in the export");
        assert.deepEqual(out.drumTracks.expert.notes.map((note) => note.tick), [0, 192, 384], "drums-only: the drums take is exported");
        assert.match(text, /section Intro 1/, "drums-only: the export has the song's sections");
        const ini = await fs.readFile(path.join(dest, "song.ini"), "utf8");
        assert.match(ini, /charter = Autochart\s*$/m, "drums-only: credited to Autochart alone, not as a mixed (human) chart");
        assert.match(ini, /autochart_generated_drums = expert/);
        const reopened = migrateRecord(createSongFromImport(await importSongFolder([
          new File([text], "notes.chart"),
          new File([ini], "song.ini"),
          new File(["OggS"], "song.ogg"),
          new File([await fs.readFile(path.join(dest, "autochart.json"))], "autochart.json"),
        ])));
        assert.deepEqual(reopened.sections?.list, songSections.list, "drums-only: the project file brings the song's sections back");
        assert.ok(exportsWithoutGuitar(reopened), "drums-only: and its drums take");
      }

      // Vocals alone: an edited take with no chart text gets a base from its
      // own tempo map; a generated one with chart text is stripped bare.
      const vocalsOnly = audioProject("vocals-only", { vocals: { takes: [vocalTake], slots: { easy: "vox-edit", medium: "vox-edit", hard: "vox-edit", expert: "vox-edit" }, lyricSets: [{ id: "set1", text: "la lo" }], lyricsPick: "set1" } });
      assert.ok(exportsWithoutGuitar(vocalsOnly), "vocals-only: a vocals take exports with no chart on the song");
      const vocalsFinal = buildFinalChartVersion({ versions: [], slots: {}, partSlotsFilled: true, song: vocalsOnly }).finalVersion;
      assert.match(vocalsFinal.chart.text, /\[SyncTrack\]\s*\{\s*0 = TS 4\s*0 = B 120000\s*\}/, "vocals-only: the base has the take's tempo map");
      assert.match(vocalsFinal.chart.text, /section Verse 1/);
      const generatedVocalChart = "[Song]\n{\n  Resolution = 192\n}\n[SyncTrack]\n{\n  0 = B 120000\n}\n[Events]\n{\n  384 = E \"phrase_start\"\n  384 = E \"lyric la\"\n  984 = E \"phrase_end\"\n}\n[ExpertVocals]\n{\n}\n";
      const bare = bareChart(generatedVocalChart);
      assert.doesNotMatch(bare, /ExpertVocals|phrase_|lyric/, "a part take's base has no vocals track or events");
      assert.match(bare, /\[Events\]/, "the base keeps its [Events]");
      {
        const id = vocalsOnly.id;
        const final = { ...vocalsOnly, versions: [vocalsFinal], settings: { ...vocalsOnly.settings, activeVersionId: vocalsFinal.id }, assets: { audio: "song.ogg" } };
        await library.saveSong(context, { record: { ...final, assets: {} } });
        await fs.writeFile(path.join(context.projectsFolder, id, "song.ogg"), "OggS");
        await library.saveSong(context, { record: final });
        const dest = path.join(root, "exports", id);
        await library.exportSongToFolder(context, id, dest, { versionId: vocalsFinal.id });
        const files = await fs.readdir(dest);
        assert.ok(files.includes("notes.mid"), "vocals-only: sung vocals export as a notes.mid");
        const ini = await fs.readFile(path.join(dest, "song.ini"), "utf8");
        const reopened = migrateRecord(createSongFromImport(await importSongFolder([
          new File([await fs.readFile(path.join(dest, "notes.mid"))], "notes.mid"),
          new File([ini], "song.ini"),
          new File(["OggS"], "song.ogg"),
          new File([await fs.readFile(path.join(dest, "autochart.json"))], "autochart.json"),
        ])));
        assert.deepEqual(reopened.parts.vocals?.takes?.map((take) => take.id), ["vox-edit"], "vocals-only: the project file brings the vocals takes back");
        assert.equal(reopened.parts.vocals.lyricsPick, "set1", "vocals-only: and its lyrics");
        assert.ok(exportsWithoutGuitar(reopened), "vocals-only: still exports after the round trip");
      }

      // A part take with more lead-in sets the audio's; on restore the song's
      // sections and a vocals take move by the lead-in they lacked.
      {
        const leadIn = { ...drumTake, id: "drum-lead", meta: { ...drumTake.meta, leadInSilenceMs: 1500, sourceVariantKey: "lead-in:1500" } };
        const record = audioProject("lead-in", {
          drums: { takes: [drumTake, leadIn], slots: { ...emptySlots, expert: leadIn.id } },
          vocals: { takes: [vocalTake], slots: { ...emptySlots, expert: vocalTake.id } },
        });
        assert.equal(audioLeadInMs(record), 1500, "a part take's lead-in counts for the export's audio");
        const file = JSON.parse(await buildProjectFile(record, { chartText: "x" }));
        const { project } = await restoreProject(file, "x");
        assert.deepEqual(project.sections.list.map((section) => section.timeSec), [2.5, 3.5], "restore: the song's sections move by the lead-in");
        assert.equal(project.parts.vocals.takes[0].vocals.offset, 1.5, "restore: a vocals take moves by the lead-in it lacked");
        assert.deepEqual(project.parts.drums.takes.map((take) => take.id), ["drum-gen", "drum-lead"], "restore: every drums take fits the audio");
      }

      // Reopening an export: what it didn't chart itself keeps its timing,
      // and a song with only drums and kept notes.mid tracks still opens.
      {
        const { bytesToBase64, midiTrackEnd } = await import("../shared/chartMidi.js");
        const { exportNotesFile, exportedVocals, keptMidiTracks } = await import("../shared/vocalsExport.js");
        const { partFinalSlots, withPartTracks } = await import("../shared/partTracks.js");
        const { buildSongIni } = await import("../shared/songIni.js");
        // A VENUE track with one note from tick 1920 to 2112 (5 to 5.5 s at 120 BPM).
        const venue = Uint8Array.from([
          0x00, 0xff, 0x03, 0x05, 0x56, 0x45, 0x4e, 0x55, 0x45,
          0x8f, 0x00, 0x90, 0x3c, 0x64, 0x81, 0x40, 0x80, 0x3c, 0x00, 0x00, 0xff, 0x2f, 0x00,
        ]);
        const kept = { resolution: 192, tempos: [{ tick: 0, value: 120000 }], offsetMs: 0, leadInMs: 0, beat: false, tracks: [{ name: "VENUE", data: bytesToBase64(venue) }] };
        const guitar = writeChartText([[0, 0, 0], [384, 1, 0]], { syncLines: ["0 = B 120000"] }).text;
        const importedVersion = { id: "imported", source: "imported-chart", chart: { text: guitar }, settings: { difficulty: "expert" } };
        const leadTake = { id: "lead", source: "generated", chart: { text: guitar }, settings: { difficulty: "expert" }, meta: { leadInSilenceMs: 2000 } };
        const song = { source: "imported-chart", meta: {}, settings: {}, chart: { text: guitar }, versions: [importedVersion, leadTake], otherTracks: kept };
        assert.equal(midiTrackEnd(keptMidiTracks(song, guitar, 2000).tracks[0].body), 2880, "kept tracks move later by the export's lead-in");
        {
          const file = JSON.parse(await buildProjectFile(song, { version: leadTake, chartText: guitar }));
          const { project } = await restoreProject(file, guitar);
          assert.equal(midiTrackEnd(keptMidiTracks(project, guitar, 0).tracks[0].body), 2880, "restore: kept tracks stay where that export put them");
        }
        // Vocals a notes.mid import brought move with the imported chart.
        const vox = {
          format: 1, resolution: 192, offset: 0, sync: { bpms: [{ tick: 0, bpm: 120 }] },
          lines: [{ id: "lead", notes: [[768, 96, 60, "hi"]], phrases: [[768, 96]], percussion: [], star: [] }],
        };
        {
          const withVocals = { ...song, otherTracks: null, parts: { vocals: { imported: vox } } };
          assert.equal(exportedVocals(withVocals, guitar, 2000).lines[0].notes[0][0], 1536, "imported vocals move by the export's lead-in");
          const file = JSON.parse(await buildProjectFile(withVocals, { version: leadTake, chartText: guitar }));
          const { project } = await restoreProject(file, guitar);
          assert.equal(exportedVocals(project, guitar, 0).lines[0].notes[0][0], 1536, "restore: imported vocals stay where that export put them");
        }
        // Drums alone with kept tracks export as a notes.mid, which reopens.
        {
          const record = { ...audioProject("drums-kept", { drums: { takes: [drumTake], slots: { ...emptySlots, expert: drumTake.id } } }), otherTracks: kept };
          const { finalVersion } = buildFinalChartVersion({ versions: [], slots: {}, partSlotsFilled: true, song: record });
          const merged = withPartTracks(finalVersion.chart.text, record, 0);
          const notes = exportNotesFile(merged.chartText, record, 0);
          assert.equal(notes.name, "notes.mid", "drums with kept tracks: a notes.mid");
          const reopened = migrateRecord(createSongFromImport(await importSongFolder([
            new File([notes.data], "notes.mid"),
            new File(["[song]\nname = Parts Only\n"], "song.ini"),
            new File(["OggS"], "song.ogg"),
            new File([await buildProjectFile({ ...record, versions: [finalVersion] }, { version: finalVersion, chartText: merged.chartText })], "autochart.json"),
          ])));
          assert.deepEqual(reopened.parts.drums.takes.map((take) => take.id), [drumTake.id], "drums with kept tracks: the export reopens with its drums take");
        }
        // A vocals slot counts only when its take has a note, and emptied
        // slots hold nothing, imported vocals included.
        {
          const silent = { ...vox, lines: [{ ...vox.lines[0], notes: [], phrases: [] }] };
          const zero = { versions: [], parts: { vocals: { takes: [{ id: "v0", source: "generated", vocals: silent }], slots: { easy: "v0", medium: "v0", hard: "v0", expert: "v0" } } } };
          assert.equal(exportsWithoutGuitar(zero), false, "a vocals take with no notes doesn't export");
          assert.deepEqual(partFinalSlots(zero).vocals, { easy: false, medium: false, hard: false, expert: false }, "and fills no slot");
          const emptied = { versions: [], parts: { vocals: { imported: vox, takes: [], slots: emptySlots } } };
          assert.equal(exportsWithoutGuitar(emptied), false, "imported vocals out of every slot don't export");
        }
        // A notes.chart's own lyrics fill the vocals slots, and leave the
        // export when their take is removed or out of the slots.
        {
          const lyricChart = guitar.replace("[Events]\n{\n}", '[Events]\n{\n  192 = E "phrase_start"\n  192 = E "lyric hel-"\n  288 = E "lyric lo"\n  480 = E "phrase_end"\n  480 = E "section Verse"\n}');
          assert.match(lyricChart, /lyric lo/);
          const lyricSong = { source: "imported-chart", meta: {}, settings: {}, chart: { text: lyricChart }, versions: [{ ...importedVersion, chart: { text: lyricChart } }] };
          assert.equal(partFinalSlots(lyricSong).vocals.expert, true, "a notes.chart's lyrics fill the vocals slots");
          assert.match(exportNotesFile(lyricChart, lyricSong).data, /lyric lo/, "and stay in the export");
          for (const vocalsPart of [{ slots: emptySlots }, { removed: ["vocals_imported"] }]) {
            const record = { ...lyricSong, parts: { vocals: vocalsPart } };
            const data = exportNotesFile(lyricChart, record).data;
            assert.doesNotMatch(data, /lyric|phrase_/, "lyrics leave the export with their take");
            assert.match(data, /section Verse/, "the chart's other events stay");
            assert.equal(partFinalSlots(record).vocals.expert, false);
          }
          // Generated vocals are marked as AI-made.
          const genVox = { id: "vox-gen", source: "generated", vocals: vox, settings: { difficulty: "expert" }, meta: { generatorId: "autochart.vocals.test", leadInSilenceMs: 0 } };
          const vocalsSong = { ...lyricSong, parts: { vocals: { takes: [genVox], slots: { easy: "vox-gen", medium: "vox-gen", hard: "vox-gen", expert: "vox-gen" } } } };
          const merged = withPartTracks(lyricChart, vocalsSong, 0);
          const { meta } = exportChartMetadata({ ...vocalsSong.versions[0], chart: { text: merged.chartText } }, {}, vocalsSong.versions, merged.parts);
          assert.equal(meta.autochart_ai_generated, "true", "generated vocals: marked as AI-generated");
          assert.equal(meta.autochart_generated_vocals, "easy,medium,hard,expert");
          assert.equal(meta.autochart_generator, "autochart.vocals.test");
          assert.match(buildSongIni(meta), /^loading_phrase = Contains AI-generated vocals\. Generated with Autochart\.$/m);
          assert.match(buildSongIni(meta), /^autochart_generated_vocals = easy,medium,hard,expert$/m);
        }
        // An imported song's own song.ini details go back out: the preview
        // moved by the lead-in, the album track, and each charted part's tier
        // only while the export carries that part as its charter made it. The
        // other parts get the app's own, marked so.
        {
          const { importedIniDetails } = await import("../src/services/songImport.js");
          const details = importedIniDetails({ preview_start_time: "30000", album_track: "9", diff_guitar: "5", diff_drums: "3", diff_bass: "-1", diff_keys: "4", diff_band: "4", diff_vocals: "x" });
          assert.deepEqual(details, { previewStartMs: 30000, albumTrack: 9, partTiers: { diff_guitar: 5, diff_drums: 3, diff_keys: 4, diff_band: 4 } }, "imported song.ini details");
          const guitarChart = "[Song]\n{\n}\n[ExpertSingle]\n{\n  0 = N 0 0\n}\n";
          const human = { difficulties: ["expert"], generatedDifficulties: [] };
          const none = { difficulties: [], generatedDifficulties: [] };
          const ini = buildSongIni({ title: "T", ...details }, { leadInMs: 2000, chartText: guitarChart, parts: { drums: human, bass: none, vocals: none } });
          assert.match(ini, /^preview_start_time = 32000$/m, "preview moved by the lead-in");
          assert.match(ini, /^album_track = 9$/m);
          for (const line of ["diff_guitar = 5", "diff_drums = 3", "diff_keys = 4", "diff_band = 4"]) assert.ok(ini.includes(`\n${line}\n`), `imported tier kept: ${line}`);
          const generated = buildSongIni(
            { title: "T", ...details, autochart_ai_generated: "true", autochart_generated_difficulties: "expert" },
            { chartText: guitarChart, parts: { drums: { difficulties: ["expert"], generatedDifficulties: ["expert"] }, bass: none, vocals: none } },
          );
          for (const key of ["diff_guitar", "diff_drums", "diff_band"]) assert.ok(!generated.includes(`\n${key} =`), `no tier for a generated part: ${key}`);
          assert.match(generated, /^diff_keys = 4$/m, "a kept track keeps its tier");
          const tiers = { guitar: 3, drums: 2, bass: 6, vocals: 9 };
          const rated = buildSongIni(
            { title: "T", ...details, autochart_ai_generated: "true", autochart_generated_difficulties: "expert" },
            { chartText: guitarChart, tiers, parts: { drums: human, bass: none, vocals: human } },
          );
          assert.match(rated, /^diff_guitar = 3$/m, "a generated part gets the app's tier");
          assert.match(rated, /^diff_drums = 3$/m, "the charter's own drums keep theirs");
          assert.match(rated, /^autochart_rated = guitar$/m);
          for (const key of ["diff_bass", "diff_vocals", "diff_band"]) assert.ok(!rated.includes(`\n${key} =`), `not there, not a tier, or not the band's: ${key}`);
          assert.match(buildSongIni({ title: "T" }, { chartText: guitarChart, tiers }), /^diff_guitar = 3$/m, "an imported part without a tier gets one too");
          const { parseSongIni } = await import("../src/services/songImport.js");
          assert.deepEqual(importedIniDetails(parseSongIni(rated)).partTiers, { diff_drums: 3, diff_keys: 4 }, "opened again, only the charter's come back");
          assert.equal(importedIniDetails({ diff_guitar: "", diff_keys: " " }).partTiers, undefined, "a blank tier is no tier");
          const noDrums = buildSongIni({ title: "T", ...details }, { chartText: guitarChart, parts: { drums: none, bass: none, vocals: none } });
          assert.ok(!noDrums.includes("\ndiff_drums ="), "no tier for a part the export leaves out");
          assert.ok(!buildSongIni({ title: "T" }).includes("preview_start_time"), "no preview without one");
        }
      }

      // Guitar takes: the Expert slot's take gives the sections; the song's
      // own are never spliced in over a guitar take.
      const guitarTake = (id, sectionName) => ({
        id, source: "generated", status: "charted", settings: { difficulty: "expert" },
        meta: { generatorId: "autochart.fretformer.v2-onnx", durationSec: 4 },
        chart: { text: writeChartText([[0, 0, 0], [192, 1, 0]], { syncLines: ["0 = B 120000"], globalEvents: [{ tick: 0, text: `E "section ${sectionName}"` }] }).text },
      });
      const take1 = guitarTake("take-1", "Take One Intro");
      const take3 = guitarTake("take-3", "Take Three Intro");
      const mixedRecord = audioProject("mixed", { drums: { takes: [drumTake], slots: { ...emptySlots, expert: drumTake.id } } });
      const mixedFinal = buildFinalChartVersion({
        versions: [take1, take3], slots: { expert: take3.id, hard: take1.id }, partSlotsFilled: true, song: mixedRecord,
      }).finalVersion;
      assert.match(mixedFinal.chart.text, /section Take Three Intro/, "mixed guitar takes: the Expert slot's sections ship");
      assert.doesNotMatch(mixedFinal.chart.text, /Take One Intro/, "mixed guitar takes: only one take's sections");
      assert.doesNotMatch(mixedFinal.chart.text, /Verse 1/, "a slotted guitar take keeps its own sections over the song's");
      const hardFirst = buildFinalChartVersion({ versions: [take1, take3], slots: { hard: take1.id, easy: take3.id } }).finalVersion;
      assert.match(hardFirst.chart.text, /Take One Intro/, "no Expert take: the hardest filled slot's sections ship");

      // A guitar take with no sections of its own: the song's go in.
      const bareTake = { ...guitarTake("take-bare", "x"), chart: { text: writeChartText([[0, 0, 0], [192, 1, 0]], { syncLines: ["0 = B 120000"] }).text } };
      const songSectioned = buildFinalChartVersion({ versions: [bareTake], slots: { expert: bareTake.id }, song: mixedRecord }).finalVersion;
      assert.match(songSectioned.chart.text, /384 = E "section Intro 1"/, "a source take with no sections: the song's go in");
      assert.equal(buildFinalChartVersion({ versions: [bareTake], slots: { expert: bareTake.id } }).finalVersion.chart.text.match(/section /g), null, "no sections anywhere: none made up");

      // An imported chart stays the base, with its own sections.
      const importedWithSections = { ...noGuitarRecord, parts: { drums: { takes: [drumTake], slots: { ...emptySlots, expert: drumTake.id } } }, sections: songSections };
      const importedFinal = buildFinalChartVersion({
        versions: importedWithSections.versions, slots: {}, partSlotsFilled: true, song: importedWithSections,
      }).finalVersion;
      assert.match(importedFinal.chart.text, /section Intro"/, "an imported chart's own sections win");
      assert.doesNotMatch(importedFinal.chart.text, /Verse 1/, "the song's sections stay out over an imported chart's");
      assert.match(importedFinal.chart.text, /Charter = "Human Author"/, "the imported chart is still the base");

      // The song's sections in seconds, as every part's editor shows them:
      // the same ones the final chart ships, from the same source.
      {
        const names = (result) => result.list.map((section) => section.name);
        const secs = (result) => result.list.map((section) => section.timeSec);
        const expertFirst = songSectionList({ slotVersions: { expert: take3, hard: take1 }, versions: [take1, take3], sections: songSections });
        assert.equal(expertFirst.from, "guitar");
        assert.deepEqual(names(expertFirst), ["Take Three Intro"], "the Expert slot's take gives the song's sections");
        assert.deepEqual(names(songSectionList({ slotVersions: { hard: take1, easy: take3 }, versions: [take1, take3] })), ["Take One Intro"], "no Expert take: the hardest filled slot's");
        // Changing the Expert slot changes the song's sections.
        assert.deepEqual(names(songSectionList({ slotVersions: { expert: take1, hard: take3 }, versions: [take1, take3] })), ["Take One Intro"]);

        const imported = noGuitarRecord.versions.find((version) => version.source === "imported-chart");
        const importedFallback = songSectionList({ slotVersions: { expert: bareTake }, versions: [bareTake, imported], sections: songSections });
        assert.equal(importedFallback.from, "imported", "a guitar take with none: the imported chart's, over the song's own");
        assert.deepEqual(names(importedFallback), ["Intro"]);
        const ownFallback = songSectionList({ slotVersions: { expert: bareTake }, versions: [bareTake], sections: songSections });
        assert.equal(ownFallback.from, "song", "no imported chart either: the song's own");
        assert.deepEqual(names(ownFallback), ["Intro 1", "Verse 1"]);
        assert.deepEqual(secs(ownFallback), [1, 2]);

        assert.equal(songSectionList({ slotVersions: {}, versions: [imported], sections: songSections }).from, "imported", "no guitar take: the imported chart's");
        const noGuitarSong = songSectionList({ slotVersions: { expert: null }, versions: [], sections: songSections });
        assert.equal(noGuitarSong.from, "song", "no guitar take and no imported chart: the song's own");
        assert.deepEqual(songSectionList({ slotVersions: {}, versions: [] }), { list: [], from: "" }, "nothing anywhere: none made up");

        // The chart's lead-in comes off: a section a second into a chart with
        // a second of lead-in is at the song's start.
        const led = { ...take3, meta: { ...take3.meta, leadInSilenceMs: 1000 }, chart: { text: take3.chart.text.replace('0 = E "section Take Three Intro"', '384 = E "section Take Three Intro"') } };
        assert.deepEqual(secs(songSectionList({ slotVersions: { expert: led }, versions: [led] })), [0], "a take's lead-in comes off its sections' times");

        // What the final chart ships is what the editors show.
        for (const [label, finalChart, shown] of [
          ["mixed guitar takes", mixedFinal, expertFirst],
          ["a guitar take with none", songSectioned, ownFallback],
          ["no guitar", drumsFinal, noGuitarSong],
          ["imported base", importedFinal, songSectionList({ slotVersions: {}, versions: importedWithSections.versions, sections: songSections })],
        ]) {
          assert.deepEqual(chartSectionList(finalChart.chart.text, versionLeadInMs(finalChart)).map((section) => [section.name, section.timeSec]),
            shown.list.map((section) => [section.name, section.timeSec]), `${label}: the final chart's sections are the ones shown`);
        }

        // Moved onto a take's own beat map by time: 60 BPM at 192, 240 BPM at
        // 480, a tempo change, and the take's own lead-in and Offset.
        const chartOf = (resolution, sync, extra = "") => `[Song]\n{\n  Resolution = ${resolution}\n${extra}}\n[SyncTrack]\n{\n${sync.map((line) => `  ${line}`).join("\n")}\n}\n[Events]\n{\n}\n`;
        const list = [{ timeSec: 1, name: "Intro 1" }, { timeSec: 3, name: "Verse 1" }];
        const ticks = (text, lead = 0) => sectionTicksOn(list, text, lead).map((section) => section.tick);
        assert.deepEqual(ticks(chartOf(192, ["0 = B 120000"])), [384, 1152], "120 BPM at 192");
        assert.deepEqual(ticks(chartOf(192, ["0 = B 60000"])), [192, 576], "60 BPM at 192");
        assert.deepEqual(ticks(chartOf(480, ["0 = B 240000"])), [1920, 5760], "240 BPM at 480");
        assert.deepEqual(ticks(chartOf(192, ["0 = B 120000", "384 = B 60000"])), [384, 768], "a tempo change after the first second");
        assert.deepEqual(ticks(chartOf(192, ["0 = B 120000"]), 500), [576, 1344], "a take's lead-in moves them later");
        assert.deepEqual(ticks(chartOf(192, ["0 = B 120000"], "  Offset = 0.5\n")), [192, 960], "its Offset moves them earlier");
        // Sections before the chart starts: the last of them holds the start.
        const early = sectionTicksOn([{ timeSec: -2, name: "A" }, { timeSec: -1, name: "B" }, { timeSec: 1, name: "C" }], chartOf(192, ["0 = B 120000"]), 0);
        assert.deepEqual(early.map((section) => [section.name, section.tick]), [["B", 0], ["C", 384]]);
        // And the guitar chart's own times come back out the same way.
        const there = sectionTicksOn(list, chartOf(480, ["0 = B 100000"]), 250).map((section) => ({ ...section, text: `${section.tick} = E "section ${section.name}"` }));
        const back = chartSectionList(chartOf(480, ["0 = B 100000"]).replace("[Events]\n{\n", `[Events]\n{\n${there.map((section) => section.text).join("\n")}\n`), 250);
        assert.deepEqual(back.map((section) => section.name), ["Intro 1", "Verse 1"]);
        back.forEach((section, i) => assert.ok(Math.abs(section.timeSec - list[i].timeSec) < 0.002, "a chart's sections round-trip through seconds"));
      }
    }

    await assert.rejects(importSongFolder([new File([generated.chart.text], "notes.chart"), new File(["OggS"], "preview.ogg")]),
      /No audio file/);
    const injection = exportChartMetadata(generated, { charter: "Someone else", genre: 'Rock\ncharter = Spoofed' });
    assert.equal(chartSongMetadata(injection.chartText).charter, "Autochart");
    assert.equal(chartSongMetadata(injection.chartText).genre, "Rock charter = Spoofed");
    const cleared = exportChartMetadata(generated, { genre: "" });
    assert.equal(chartSongMetadata(cleared.chartText).genre, undefined);

    {
      // Star power moved onto another beat map keeps a length of at least a tick,
      // and the export writes none a game can't read.
      const { withPartTracks } = await import("../shared/partTracks.js");
      const { exportNotesFile } = await import("../shared/vocalsExport.js");
      const chartAt = (resolution, track, body) => `[Song]\n{\n  Resolution = ${resolution}\n  Offset = 0\n}\n[SyncTrack]\n{\n  0 = TS 4\n  0 = B 120000\n}\n[Events]\n{\n}\n[${track}]\n{\n${body.map((line) => `  ${line}`).join("\n")}\n}\n`;
      const guitarChart = chartAt(192, "ExpertSingle", ["0 = N 0 0", "192 = N 1 0"]);
      const drumTake = { id: "drums_star", source: "generated", chart: { text: chartAt(480, "ExpertDrums", ["0 = N 1 0", "480 = N 2 0", "480 = S 2 1", "480 = S 2 1"]) }, settings: { difficulty: "expert" }, meta: {} };
      const starRecord = { versions: [{ id: "guitar", chart: { text: guitarChart } }], parts: { drums: { takes: [drumTake], slots: { expert: drumTake.id } } } };
      const moved = withPartTracks(guitarChart, starRecord, 0).chartText;
      assert.match(moved, /192 = S 2 1\b/, "a one-tick phrase moved to a coarser grid keeps a tick");
      assert.doesNotMatch(moved, /S 2 0\b/, "no star power of length 0");
      const written = exportNotesFile(moved, starRecord, 0, { midi: false }).data;
      assert.equal(written.match(/= S 2 /g).length, 1, "the same phrase twice is written once");
    }
    {
      // A final chart uses one take's star power and solos for every
      // difficulty of a part (the Expert slot's take, else the hardest
      // filled), so its notes.chart and notes.mid agree.
      const { withPartTracks, otherPhraseSource, phraseSourceDifficulty, importedPartTakeId } = await import("../shared/partTracks.js");
      const { chartToMidi } = await import("../shared/chartMidi.js");
      const { midiToChart } = await import("../src/lib/chart/midiChart.js");
      const { importedFinalSlotSeed } = await import("../shared/finalSlots.js");
      // A chart at a resolution and tempo with tracks given as [name, lines].
      const chartWith = (resolution, bpm, tracks) =>
        `[Song]\n{\n  Resolution = ${resolution}\n  Offset = 0\n}\n[SyncTrack]\n{\n  0 = TS 4\n  0 = B ${bpm * 1000}\n}\n[Events]\n{\n}\n` +
        tracks.map(([name, lines]) => `[${name}]\n{\n${lines.map((line) => `  ${line}`).join("\n")}\n}\n`).join("");
      // A track's star power, fills, rolls, swells and solos, as its lines.
      const phrasesIn = (text, name) => {
        const lines = String(text).split("\n");
        const at = lines.findIndex((line) => line.trim() === `[${name}]`);
        if (at < 0) return null;
        const end = lines.indexOf("}", at);
        return lines.slice(at + 2, end).map((line) => line.trim()).filter((line) => /= S (?:2|64|65|66) |= E solo/.test(line))
          .sort((a, b) => parseInt(a) - parseInt(b));
      };
      const notesIn = (text, name) => {
        const lines = String(text).split("\n");
        const at = lines.findIndex((line) => line.trim() === `[${name}]`);
        return lines.slice(at + 2, lines.indexOf("}", at)).map((line) => line.trim()).filter((line) => /= N /.test(line));
      };
      const gen = (id, difficulty, text) => ({ id, source: "generated", status: "charted", settings: { difficulty }, meta: { durationSec: 20 }, chart: { text } });

      // Guitar: Expert from one take, Hard from another with its own phrases.
      const guitarA = gen("guitar-a", "expert", chartWith(192, 120, [["ExpertSingle", ["0 = N 0 0", "192 = N 1 0", "384 = N 2 0", "768 = N 3 0", "192 = S 2 384", "768 = S 2 192", "384 = E solo", "576 = E soloend"]]]));
      const guitarB = gen("guitar-b", "hard", chartWith(192, 120, [["HardSingle", ["0 = N 0 0", "96 = N 1 0", "480 = N 2 0", "0 = S 2 96", "480 = S 2 96", "96 = E solo", "288 = E soloend"]]]));
      const mixedGuitar = buildFinalChartVersion({ versions: [guitarA, guitarB], slots: { expert: "guitar-a", hard: "guitar-b" } }).finalVersion.chart.text;
      assert.deepEqual(phrasesIn(mixedGuitar, "ExpertSingle"), ["192 = S 2 384", "384 = E solo", "576 = E soloend", "768 = S 2 192"], "guitar: Expert keeps its own phrases");
      assert.deepEqual(phrasesIn(mixedGuitar, "HardSingle"), phrasesIn(mixedGuitar, "ExpertSingle"), "guitar: Hard has Expert's star power and solos");
      assert.deepEqual(notesIn(mixedGuitar, "HardSingle"), ["0 = N 0 0", "96 = N 1 0", "480 = N 2 0"], "guitar: Hard's notes stay its own");
      // Expert empty: the hardest filled slot's take gives them.
      const hardOnly = buildFinalChartVersion({ versions: [guitarA, guitarB], slots: { hard: "guitar-b", easy: "guitar-a" } }).finalVersion.chart.text;
      assert.deepEqual(phrasesIn(hardOnly, "EasySingle"), phrasesIn(hardOnly, "HardSingle"), "guitar: no Expert, Hard's take gives Easy its phrases");
      assert.deepEqual(phrasesIn(hardOnly, "HardSingle"), ["0 = S 2 96", "96 = E solo", "288 = E soloend", "480 = S 2 96"], "guitar: and Hard keeps its own");
      // A take with no phrases in the source leaves none anywhere.
      const bare = gen("guitar-c", "expert", chartWith(192, 120, [["ExpertSingle", ["0 = N 0 0"]]]));
      assert.deepEqual(phrasesIn(buildFinalChartVersion({ versions: [bare, guitarB], slots: { expert: "guitar-c", hard: "guitar-b" } }).finalVersion.chart.text, "HardSingle"), [], "guitar: an Expert take without star power or solos clears Hard's");

      // An imported chart has no exception: its Expert's star power and solos
      // serve its lower difficulties too.
      const importedText = chartWith(192, 120, [
        ["ExpertSingle", ["0 = N 0 0", "192 = N 1 0", "0 = S 2 192"]],
        ["HardSingle", ["0 = N 0 0", "192 = N 1 0", "192 = S 2 96", "0 = E solo", "192 = E soloend"]],
      ]);
      const importedChart = { id: "imported", source: "imported-chart", settings: { difficulty: "expert" }, meta: { durationSec: 20 }, chart: { text: importedText } };
      const importedFinal = buildFinalChartVersion({ versions: [importedChart], slots: importedFinalSlotSeed([importedChart]) }).finalVersion.chart.text;
      assert.deepEqual(phrasesIn(importedFinal, "ExpertSingle"), ["0 = S 2 192"], "imported guitar: Expert's own");
      assert.deepEqual(phrasesIn(importedFinal, "HardSingle"), ["0 = S 2 192"], "imported guitar: Hard has Expert's, not the ones it was charted with");
      assert.equal(phraseSourceDifficulty({ expert: "guitar_imported_expert", hard: "guitar_imported_hard" }), "expert", "an imported Expert is the source like any other");
      assert.equal(phraseSourceDifficulty({ hard: "drums_imported_hard", easy: "drums_generated" }), "hard");
      assert.equal(phraseSourceDifficulty({ expert: "", hard: "", medium: "", easy: "" }), "");
      assert.equal(otherPhraseSource({ expert: "guitar-a", hard: "guitar-b" }, "guitar-b"), "expert", "the Hard take is told Expert's gives the phrases");
      assert.equal(otherPhraseSource({ expert: "guitar-a", hard: "guitar-b" }, "guitar-a"), "", "the source take isn't");
      assert.equal(otherPhraseSource({ expert: "guitar-a", hard: "guitar-b" }, "elsewhere"), "", "a take outside the final chart isn't");
      // One imported difficulty with a generated one: the imported take is Expert, so its phrases rule.
      const importedMix = buildFinalChartVersion({
        versions: [importedChart, gen("easy-gen", "easy", chartWith(192, 120, [["EasySingle", ["0 = N 0 0", "96 = S 2 96"]]]))],
        slots: { expert: "guitar_imported_expert", hard: "guitar_imported_hard", easy: "easy-gen" },
      }).finalVersion.chart.text;
      assert.deepEqual(phrasesIn(importedMix, "EasySingle"), ["0 = S 2 192"], "imported Expert with a generated Easy: Expert's phrases");
      assert.deepEqual(phrasesIn(importedMix, "HardSingle"), ["0 = S 2 192"], "and on the imported Hard too");

      // Drums and bass on other beat maps than the final chart's (192 at 120).
      // Drum take A: 480 at 120 BPM (2.5 ticks to one); B: 192 at 90 BPM.
      const drumA = gen("drum-a", "expert", chartWith(480, 120, [["ExpertDrums", ["0 = N 0 0", "480 = N 1 0", "960 = N 2 0", "960 = S 2 960", "0 = S 64 480", "1440 = S 65 480", "1920 = S 66 480", "480 = E solo", "1440 = E soloend"]]]));
      const drumB = gen("drum-b", "hard", chartWith(192, 90, [["HardDrums", ["0 = N 0 0", "192 = N 1 0", "192 = S 2 192", "0 = S 64 96", "384 = E solo", "576 = E soloend"]]]));
      const guitarBase = chartWith(192, 120, [["ExpertSingle", ["0 = N 0 0", "192 = N 1 0"]]]);
      const drumRecord = (slots, takes = [drumA, drumB]) => ({ versions: [{ id: "guitar", chart: { text: guitarBase } }], parts: { drums: { takes, slots } } });
      const drumsFinal = withPartTracks(guitarBase, drumRecord({ expert: "drum-a", hard: "drum-b" }), 0).chartText;
      const drumPhrases = ["0 = S 64 192", "192 = E solo", "384 = S 2 384", "576 = S 65 192", "576 = E soloend", "768 = S 66 192"];
      assert.deepEqual(phrasesIn(drumsFinal, "ExpertDrums"), drumPhrases, "drums: Expert's star power, fills, rolls, swells and solos moved to the final chart's grid");
      assert.deepEqual(phrasesIn(drumsFinal, "HardDrums"), drumPhrases, "drums: Hard has Expert's");
      // Hard's notes keep their place in time: 192 ticks at 90 BPM is 256 at 120.
      assert.deepEqual(notesIn(drumsFinal, "HardDrums"), ["0 = N 0 0", "256 = N 1 0"], "drums: Hard's notes are moved by time");
      const drumsHardSource = withPartTracks(guitarBase, drumRecord({ hard: "drum-b", easy: "drum-a" }), 0).chartText;
      assert.deepEqual(phrasesIn(drumsHardSource, "EasyDrums"), phrasesIn(drumsHardSource, "HardDrums"), "drums: no Expert, the Hard take gives Easy its phrases");
      assert.deepEqual(phrasesIn(drumsHardSource, "HardDrums"), ["0 = S 64 128", "256 = S 2 256", "512 = E solo", "768 = E soloend"], "drums: Hard's own, moved from 90 BPM");
      // Imported drums have no exception either.
      const drumsImportedText = chartWith(192, 120, [
        ["ExpertDrums", ["0 = N 0 0", "192 = N 1 0", "0 = S 2 192", "0 = S 64 96"]],
        ["HardDrums", ["0 = N 0 0", "192 = N 1 0", "96 = S 2 96"]],
      ]);
      const importedDrumsRecord = { versions: [{ id: "imported", source: "imported-chart", chart: { text: drumsImportedText } }] };
      const importedDrums = withPartTracks(guitarBase, importedDrumsRecord, 0).chartText;
      assert.deepEqual(phrasesIn(importedDrums, "ExpertDrums"), ["0 = S 2 192", "0 = S 64 96"], "imported drums: Expert's own");
      assert.deepEqual(phrasesIn(importedDrums, "HardDrums"), ["0 = S 2 192", "0 = S 64 96"], "imported drums: Hard has Expert's");
      // A generated Hard beside imported Expert takes Expert's.
      const mixedDrums = withPartTracks(guitarBase, { ...importedDrumsRecord, parts: { drums: { takes: [drumB], slots: { expert: importedPartTakeId("drums", "expert"), hard: "drum-b" } } } }, 0).chartText;
      assert.deepEqual(phrasesIn(mixedDrums, "HardDrums"), ["0 = S 2 192", "0 = S 64 96"], "drums: a generated Hard under an imported Expert takes its phrases");

      // Bass: star power and solos only.
      const bassA = gen("bass-a", "expert", chartWith(480, 120, [["ExpertDoubleBass", ["0 = N 0 0", "480 = N 1 0", "480 = S 2 960", "0 = E solo", "480 = E soloend"]]]));
      const bassB = gen("bass-b", "hard", chartWith(192, 90, [["HardDoubleBass", ["0 = N 0 0", "192 = N 1 0", "0 = S 2 192"]]]));
      const bassFinal = withPartTracks(guitarBase, { versions: [{ id: "guitar", chart: { text: guitarBase } }], parts: { bass: { takes: [bassA, bassB], slots: { expert: "bass-a", hard: "bass-b" } } } }, 0).chartText;
      assert.deepEqual(phrasesIn(bassFinal, "ExpertDoubleBass"), ["0 = E solo", "192 = S 2 384", "192 = E soloend"], "bass: Expert's, moved to the final chart's grid");
      assert.deepEqual(phrasesIn(bassFinal, "HardDoubleBass"), phrasesIn(bassFinal, "ExpertDoubleBass"), "bass: Hard has Expert's");

      // The notes.mid agrees with the notes.chart: every difficulty's star
      // power and solos in the .chart are the ones the MIDI keeps once.
      const withEverything = withPartTracks(mixedGuitar, {
        versions: [{ id: "guitar", chart: { text: mixedGuitar } }],
        parts: {
          drums: { takes: [drumA, drumB], slots: { expert: "drum-a", hard: "drum-b" } },
          bass: { takes: [bassA, bassB], slots: { expert: "bass-a", hard: "bass-b" } },
        },
      }, 0).chartText;
      const viaMidi = midiToChart(chartToMidi(withEverything).bytes).chartText;
      for (const track of ["Single", "Drums", "DoubleBass"]) {
        const shared = phrasesIn(withEverything, `Expert${track}`).filter((line) => /= S (?:2|64) |= E solo/.test(line));
        assert.ok(shared.some((line) => /= S 2 /.test(line)) && shared.some((line) => /E solo$/.test(line)), `${track}: the check has star power and a solo`);
        for (const difficulty of ["Expert", "Hard"]) {
          const own = (phrasesIn(withEverything, `${difficulty}${track}`) || []).filter((line) => /= S (?:2|64) |= E solo/.test(line));
          assert.deepEqual(own, shared, `${track}: the .chart's ${difficulty} phrases are one set`);
          const read = (phrasesIn(viaMidi, `${difficulty}${track}`) || []).filter((line) => /= S (?:2|64) |= E solo/.test(line));
          assert.deepEqual(read, shared, `${track}: the notes.mid's ${difficulty} phrases are the .chart's`);
        }
      }
    }
    console.log("chart metadata: genre, fixed AI credit, mixed/edited lineage, export, re-import, part-only export, song sections, song audio choice and star power passed");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
