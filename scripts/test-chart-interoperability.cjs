#!/usr/bin/env node
"use strict";

const assert = require("assert/strict");
const fs = require("fs");
const path = require("path");
const chartWriter = require("../shared/chartWriter.js");

(async () => {
  const parser = await import("../src/lib/chart/parseChart.js");
  const fixtureRoot = path.join(__dirname, "..", "fixtures", "chart-interoperability");
  const standard = parser.parseChart(fs.readFileSync(path.join(fixtureRoot, "clone-hero-standard.chart"), "utf8"));
  assert.equal(standard.song.name, "Fixture Song");
  assert.equal(standard.song.offset, -0.25);
  assert.equal(standard.sync.bpms.length, 2);
  assert.equal(standard.tracks.expert.notes.length, 5);
  assert.deepEqual(standard.tracks.expert.notes[0].frets, [0, 2]);
  assert.equal(standard.tracks.expert.notes[1].force, true);
  assert.equal(standard.tracks.expert.notes[2].open, true);
  assert.equal(standard.tracks.expert.notes[3].tap, true);

  const raw = parser.parseChart(fs.readFileSync(path.join(fixtureRoot, "moonscraper-raw-metadata.chart"), "utf8"));
  assert.equal(raw.song.name, 'Folder \\ Charts \\"quoted\\"');
  assert.equal(raw.song.artist, "Artist \\\\ A");
  assert.equal(raw.song.charter, "Charter \\\\ Name");
  assert.equal(raw.tracks.hard.notes.length, 5);

  const generated = chartWriter.writeChartText([[0, 0, 96], [192, 5, 0]], {
    title: 'Folder \\ Charts "quoted"',
    artist: "Artist \\\\ A",
    charter: "Charter \\\\ Name",
    difficulty: "hard",
    syncLines: ["0 = B 120000"],
  }).text;
  assert.match(generated, /Name = "Folder \\ Charts "quoted""/);
  assert.match(generated, /Artist = "Artist \\\\ A"/);
  assert.doesNotMatch(generated, /\\n|\\r|\\\\"/);
  const roundTrip = parser.parseChart(generated);
  assert.equal(roundTrip.song.name, 'Folder \\ Charts "quoted"');
  assert.equal(roundTrip.song.artist, "Artist \\\\ A");
  assert.equal(roundTrip.song.charter, "Charter \\\\ Name");
  assert.equal(roundTrip.tracks.hard.notes.length, 2);

  // Back-to-back solos: the first ends on the tick the second starts.
  const solos = "[Song]\n{\n  Resolution = 192\n}\n[SyncTrack]\n{\n  0 = B 120000\n}\n[ExpertSingle]\n{\n" +
    "  0 = E solo\n  0 = N 0 0\n  768 = E soloend\n  768 = E solo\n  768 = N 1 0\n  1536 = E soloend\n}\n";
  const twoSolos = [{ startTick: 0, endTick: 768 }, { startTick: 768, endTick: 1536 }];
  assert.deepEqual(parser.parseChart(solos).tracks.expert.solos, twoSolos);
  const { parseEditableChart } = await import("../src/pages/generate/edit/chartEditor.js");
  assert.deepEqual(parseEditableChart(solos).ranges.map(({ startTick, endTick }) => ({ startTick, endTick })), twoSolos);

  // Star power a game can read: whole ticks, lengths of 1 or more, in order,
  // none over another.
  const { cleanStarPower } = require("../shared/chartWriter.js");
  const track = (body, eol = "\n") => ["[Song]", "{", "  Resolution = 192", "}", "[ExpertSingle]", "{", ...body, "}", ""].join(eol);
  const starLines = (text) => text.split(/\r?\n/).filter((line) => /= S /.test(line)).map((line) => line.trim());
  const notes = ["  0 = N 0 0", "  96 = N 1 0", "  600 = N 2 0"];
  const fine = track([...notes, "  0 = S 2 100", "  600 = S 2 24", "  96 = S 64 48"]);
  assert.equal(cleanStarPower(fine), fine, "a chart that is fine comes back unchanged");
  assert.equal(cleanStarPower(fine, { dropEmpty: true }), fine, "...also when empty phrases are dropped");
  assert.equal(cleanStarPower(track([...notes, "  0 = S 2 100", "  100 = S 2 24"])), track([...notes, "  0 = S 2 100", "  100 = S 2 24"]), "touching phrases stay two");
  const messy = track([...notes, "  600 = S 2 24", "  0 = S 2 100", "  0 = S 2 100", "  50 = S 2 100", "  300 = S 2 0", "  310 = S 2 -4",
    "  320 = S 2 abc", "  330 = S 2 Infinity", "  340 = S 2", "  NaN = S 2 10", "  400.5 = S 2 24", "  500 = S 2 10.6", "  96 = S 64 0", "  96 = S 66 10.4"]);
  const cleaned = cleanStarPower(messy);
  assert.deepEqual(starLines(cleaned), ["0 = S 2 150", "401 = S 2 24", "500 = S 2 11", "96 = S 66 10", "600 = S 2 24"],
    "overlaps join, bad lines go, the rest are rounded, star power in tick order");
  assert.equal(cleanStarPower(cleaned), cleaned, "cleaning twice changes nothing");
  assert.deepEqual(starLines(cleanStarPower(messy, { dropEmpty: true })), ["0 = S 2 150", "96 = S 66 10", "600 = S 2 24"], "star power over no note goes with dropEmpty");
  const ticksOf = (text) => text.split("\n").map((line) => Number(line.match(/^\s*(\d+)\s*=/)?.[1])).filter(Number.isFinite);
  assert.deepEqual(ticksOf(cleanStarPower(track([...notes, "  600 = S 2 24", "  0 = S 2 10"]))), [0, 0, 96, 600, 600], "star power lands in tick order among the notes");
  assert.equal(cleanStarPower(track([...notes, "  0 = S 2 1.5", "  1 = S 2 100"], "\r\n")), track([notes[0], "  0 = S 2 101", notes[1], notes[2]], "\r\n"), "CRLF text keeps its line ends");
  const outside = "[Song]\n{\n}\n[Events]\n{\n  0 = S 2 abc\n}\n";
  assert.equal(cleanStarPower(outside), outside, "only instrument tracks are cleaned");

  // The editor writes only valid star power, and what it is asked for can't
  // make a bad range.
  const { writeEditableChart } = await import("../src/pages/generate/edit/chartEditor.js");
  const { createEditorState, editorReducer } = await import("../src/pages/generate/edit/editorReducer.js");
  assert.deepEqual(starLines(writeEditableChart(messy, parseEditableChart(messy))).filter((line) => /S 2/.test(line)), ["0 = S 2 150", "500 = S 2 11", "600 = S 2 24"],
    "the editor writes only valid star power");
  let state = createEditorState(parseEditableChart(fine));
  for (const [startTick, endTick] of [[Infinity, -Infinity], [NaN, 10], [undefined, 10], [10.4, 50.6], [700, 700], [-30, 20]]) {
    state = editorReducer(state, { type: "addRange", kind: "starPower", startTick, endTick });
  }
  state = editorReducer(state, { type: "updateRange", id: state.doc.ranges[0].id, endTick: NaN });
  for (const range of state.doc.ranges) {
    assert.ok(Number.isInteger(range.startTick) && Number.isInteger(range.endTick) && range.startTick >= 0 && range.endTick > range.startTick, `a whole, ordered range (${range.startTick}-${range.endTick})`);
  }
  assert.deepEqual(starLines(writeEditableChart(fine, state.doc)).filter((line) => /S 2/.test(line)), ["0 = S 2 100", "600 = S 2 24"], "ranges that aren't numbers add nothing");

  // Every note keeps the type it shows: an edit near a note never flips it
  // between strum and HOPO, and undo puts back exactly what was there.
  {
    const { noteKinds } = await import("../src/pages/generate/edit/editorReducer.js");
    const open = (lines) => createEditorState(parseEditableChart(track(lines)));
    const kindAt = (st, tick) => {
      const note = st.doc.notes.find((n) => n.tick === tick);
      return noteKinds(st.doc.notes, st.doc.resolution).get(note.id).kind;
    };
    const idAt = (st, tick) => st.doc.notes.find((n) => n.tick === tick).id;
    // 0 green, 96 red (strum), 144 yellow forced to a strum (a HOPO unforced).
    const run = ["  0 = N 0 0", "  96 = N 1 0", "  144 = N 2 0", "  144 = N 5 0"];
    let st = open(run);
    assert.deepEqual([0, 96, 144].map((tick) => kindAt(st, tick)), ["strum", "strum", "strum"], "the forced note opens as the strum it plays");
    assert.equal(st.doc.notes.find((n) => n.tick === 0).force, false, "opening rewrites no flags");

    const moved = editorReducer(st, { type: "moveNotes", ids: [idAt(st, 144)], deltaTick: 256 });
    assert.equal(kindAt(moved, 400), "strum", "a forced strum moved away stays a strum");
    assert.equal(editorReducer(moved, { type: "undo" }).doc, st.doc, "undo puts back the same doc");

    const cut = editorReducer(st, { type: "deleteNotes", ids: [idAt(st, 96)] });
    assert.equal(kindAt(cut, 144), "strum", "deleting the note before it keeps it a strum");

    const before = open(["  0 = N 0 0", "  200 = N 1 0"]);
    const added = editorReducer(before, { type: "addNote", tick: 150, lane: 2, kind: "strum" });
    assert.equal(kindAt(added, 200), "strum", "a note added just before a strum keeps it a strum");
    assert.equal(kindAt(added, 150), "strum", "the new note is the type asked for");
    const tapped = editorReducer(before, { type: "addNote", tick: 400, lane: 3, kind: "tap" });
    assert.equal(kindAt(tapped, 400), "tap", "a new tap is a tap");
    const hopo = editorReducer(before, { type: "addNote", tick: 1000, lane: 3, kind: "hopo" });
    assert.equal(kindAt(hopo, 1000), "hopo", "a lone new HOPO is forced to one");

    // 0 green, 40 red: a HOPO without flags. A fret added makes a chord that
    // stays a HOPO; a note moved onto it joins it and it keeps its type.
    const pair = open(["  0 = N 0 0", "  40 = N 1 0"]);
    assert.equal(kindAt(pair, 40), "hopo");
    const chord = editorReducer(pair, { type: "addNote", tick: 40, lane: 3, kind: "strum" });
    assert.deepEqual(chord.doc.notes.find((n) => n.tick === 40).lanes, [1, 3]);
    assert.equal(kindAt(chord, 40), "hopo", "a chord made from a HOPO stays a HOPO");
    const third = open(["  0 = N 0 0", "  40 = N 1 0", "  300 = N 4 0"]);
    const merged = editorReducer(third, { type: "moveNotes", ids: [idAt(third, 300)], deltaTick: -260 });
    assert.equal(merged.doc.notes.length, 2, "the moved note joins the one there");
    assert.equal(kindAt(merged, 40), "hopo", "the note already there keeps its type");

    // Pasted notes play as they did when copied, wherever they land.
    const pasted = editorReducer(before, { type: "pasteNotes", at: 2000, notes: [{ ...pair.doc.notes[1], tick: 0, kind: "hopo" }] });
    assert.equal(kindAt(pasted, 2000), "hopo", "a pasted HOPO stays a HOPO far from other notes");
    const onto = editorReducer(pair, { type: "pasteNotes", at: 40, notes: [{ ...pair.doc.notes[0], lanes: [4], sustainsByLane: { 4: 0 }, tick: 0, kind: "strum" }] });
    // A paste onto a note replaces it: the pasted note lands as copied (its
    // own frets and type, no chord with the old one), and only it is picked.
    const ontoNotes = onto.doc.notes.filter((n) => n.tick === 40);
    assert.equal(onto.doc.notes.length, 2, "a paste onto a note replaces it");
    assert.equal(ontoNotes.length, 1, "…one note on that tick");
    assert.deepEqual(ontoNotes[0].lanes, [4], "…with the pasted frets only, not merged into a chord");
    assert.equal(kindAt(onto, 40), "strum", "…playing as the type it was copied as");
    assert.notEqual(ontoNotes[0].id, pair.doc.notes[1].id, "…as a new note");
    assert.deepEqual(onto.selectedNoteIds, [ontoNotes[0].id], "only the pasted note is picked");
    const picked = editorReducer({ ...pair, selectedNoteIds: pair.doc.notes.map((n) => n.id) }, { type: "pasteNotes", at: 960, notes: [{ ...pair.doc.notes[0], tick: 0, kind: "strum" }] });
    assert.deepEqual(picked.selectedNoteIds, [picked.doc.notes.find((n) => n.tick === 960).id], "a paste picks only the pasted notes, not what was picked before");

    // Duplicate: the span plus a grid step, on the grid; types and sustains
    // ride along, and one undo takes it back.
    const { duplicateOffset } = await import("../src/pages/generate/edit/chartEditor.js");
    assert.equal(duplicateOffset(0, 12, 192), 12, "one note goes a grid step on");
    assert.equal(duplicateOffset(144, 48, 192), 192, "a trill repeats after itself");
    assert.equal(duplicateOffset(100, 48, 192), 192, "an off-grid span rounds up to the grid");
    assert.equal(duplicateOffset(0, 0, 192), 24, "grid off steps a 1/32 note");
    const trill = open(["  0 = N 0 0", "  48 = N 1 0", "  96 = N 0 0", "  144 = N 1 192"]);
    const dupAt = (st, ids, offset) => {
      const picked = st.doc.notes.filter((n) => ids.includes(n.id));
      const first = Math.min(...picked.map((n) => n.tick));
      return editorReducer(st, { type: "pasteNotes", at: first + offset, notes: picked.map((n) => ({ ...n, tick: n.tick - first, kind: noteKinds(st.doc.notes, 192).get(n.id).kind })) });
    };
    const all = trill.doc.notes.map((n) => n.id);
    const twice = dupAt(dupAt(trill, all, duplicateOffset(144, 48, 192)), all, 0).doc;
    assert.equal(dupAt(trill, all, duplicateOffset(144, 48, 192)).doc.notes.length, 8, "the trill is copied after itself");
    const once = dupAt(trill, all, duplicateOffset(144, 48, 192));
    assert.deepEqual(once.doc.notes.slice(4).map((n) => n.tick), [192, 240, 288, 336], "…at the same spacing");
    assert.equal(once.doc.notes[7].sustainsByLane[1], 192, "…with its sustain");
    assert.equal(once.selectedNoteIds.length, 4, "…and the copy is picked");
    assert.equal(editorReducer(once, { type: "undo" }).doc, trill.doc, "one undo takes the copy back");
    void twice;

    // Split chords keep the chord's type; snapping keeps each note's.
    const chords = open(["  0 = N 0 0", "  0 = N 1 0", "  500 = N 2 0"]);
    const split = editorReducer(chords, { type: "splitChords", ids: [idAt(chords, 0)], snap: "1/16" });
    assert.deepEqual(split.doc.notes.map((n) => noteKinds(split.doc.notes, 192).get(n.id).kind), ["strum", "strum", "strum"], "a split chord's notes stay strums");
    const loose = open(["  0 = N 0 0", "  200 = N 1 0", "  250 = N 2 0"]);
    assert.equal(kindAt(loose, 250), "hopo");
    const snapped = editorReducer(loose, { type: "quantizeSelection", ids: [idAt(loose, 250)], snap: "1/8" });
    assert.equal(kindAt(snapped, 288), "hopo", "a HOPO snapped further from the note before stays a HOPO");
  }

  // The export writes the same star power for the .chart and the .mid.
  const { exportNotesFile } = await import("../shared/vocalsExport.js");
  const exported = exportNotesFile(messy, {}, 0, { midi: false });
  assert.deepEqual(starLines(exported.data).filter((line) => /S 2/.test(line)), ["0 = S 2 150", "600 = S 2 24"], "the export drops star power over no note");

  // ---------- imported songs keep every part ----------
  {
    const { chartToMidi } = await import("../shared/chartMidi.js");
    const { parseMidi, pairNotes } = await import("../src/lib/chart/midiFile.js");
    const { importSongFolder } = await import("../src/services/songImport.js");
    const { createSongFromImport, migrateRecord } = await import("../src/services/songSchema.js");
    const { buildFinalChartVersion } = await import("../src/services/finalChart.js");
    const chartOf = (sync, tracks, extra = {}) => [
      "[Song]", "{", `  Name = "${extra.name || "Kept"}"`, `  Resolution = ${extra.resolution || 480}`, `  Offset = ${extra.offset || 0}`,
      ...(extra.song || []), "}", "[SyncTrack]", "{", ...sync.map((line) => `  ${line}`), "}",
      "[Events]", "{", ...(extra.events || []).map((line) => `  ${line}`), "}",
      ...Object.entries(tracks).flatMap(([name, lines]) => [`[${name}]`, "{", ...lines.map((line) => `  ${line}`), "}"]), "",
    ].join("\n");
    const songFile = (text, name) => new File([text], name);
    const ogg = () => new File(["OggS"], "song.ogg");
    // A Pro Guitar track as a notes.mid holds it: its name, one note a beat in.
    const realGuitar = new Uint8Array([0, 0xff, 0x03, 16, ...Buffer.from("PART REAL_GUITAR"), 0x83, 0x60, 0x90, 60, 100, 0x83, 0x60, 0x80, 60, 0, 0, 0xff, 0x2f, 0]);
    const midChart = chartOf(["0 = TS 4", "0 = B 120000"], { ExpertSingle: ["480 = N 0 0", "960 = N 1 0"] }, { events: ['0 = E "section Intro"'] });
    const mid = chartToMidi(midChart, { tracks: [{ name: "PART REAL_GUITAR", body: realGuitar }], beat: true }).bytes;

    // A folder with both files opens its notes.mid, as the games do, and keeps
    // the tracks the app can't open.
    const both = await importSongFolder([songFile(mid, "notes.mid"),
      songFile(chartOf(["0 = B 120000"], { HardSingle: ["0 = N 2 0"] }), "notes.chart"), songFile("[song]\nname = Kept", "song.ini"), ogg()]);
    assert.deepEqual(Object.keys(parser.parseChart(both.chartText).tracks), ["expert"], "notes.mid wins over notes.chart");
    assert.deepEqual(both.otherTracks.tracks.map((track) => track.name), ["PART REAL_GUITAR"]);
    assert.ok(both.warnings.some((warning) => /Pro Guitar/.test(warning) && /export/.test(warning)), "the warning says what is kept");
    const record = migrateRecord(createSongFromImport(both));
    assert.deepEqual(record.otherTracks.tracks.map((track) => track.name), ["PART REAL_GUITAR"], "the song keeps them");
    const importedText = record.versions.find((version) => version.source === "imported-chart").chart.text;
    const same = exportNotesFile(importedText, record, 0);
    assert.equal(same.name, "notes.mid", "a song with kept tracks exports as notes.mid");
    const sameMidi = parseMidi(same.data);
    const keptTrack = sameMidi.tracks.find((track) => track.name === "PART REAL_GUITAR");
    assert.deepEqual([...keptTrack.body], [...realGuitar], "on the same beat map a kept track is the same bytes");
    assert.ok(sameMidi.tracks.some((track) => track.name === "PART GUITAR"));
    // On another beat map it moves by time: a beat at 120 BPM is half a beat at 60.
    const slower = chartOf(["0 = TS 4", "0 = B 60000"], { ExpertSingle: ["96 = N 0 0", "960 = N 1 0"] }, { resolution: 192 });
    const moved = parseMidi(exportNotesFile(slower, record, 0).data);
    assert.deepEqual(pairNotes(moved.tracks.find((track) => track.name === "PART REAL_GUITAR").events).map((note) => [note.tick, note.length]), [[96, 96]]);
    // BEAT is the export's own: a downbeat (12) each bar, 13 on the other beats.
    const beat = pairNotes(moved.tracks.find((track) => track.name === "BEAT").events);
    assert.deepEqual(beat.slice(0, 5).map((note) => [note.tick, note.key]), [[0, 12], [192, 13], [384, 13], [576, 13], [768, 12]]);
    // Six-fret guitar goes into the notes.mid too (white 1 on Expert is key 95).
    const ghl = parseMidi(exportNotesFile(chartOf(["0 = B 120000"], { ExpertSingle: ["0 = N 0 0"], ExpertGHLGuitar: ["480 = N 0 0", "960 = N 3 0"] }), record, 0).data);
    const ghlTrack = ghl.tracks.find((track) => track.name === "PART GUITAR GHL");
    assert.ok(ghlTrack, "GHL guitar is kept in a notes.mid export");
    assert.deepEqual(pairNotes(ghlTrack.events).filter((note) => note.key >= 94 && note.key <= 100).map((note) => [note.tick, note.key]), [[480, 95], [960, 98]]);

    // Vocals with words but no sung notes aren't vocals the app reads: they
    // stay as they came.
    const wordsOnly = new Uint8Array([0, 0xff, 0x03, 11, ...Buffer.from("PART VOCALS"), 0, 0x90, 105, 100, 0, 0xff, 0x05, 2, ...Buffer.from("la"),
      0x83, 0x60, 0x80, 105, 0, 0, 0xff, 0x2f, 0]);
    const lyricsOnly = await importSongFolder([songFile(chartToMidi(midChart, { tracks: [{ name: "PART VOCALS", body: wordsOnly }] }).bytes, "notes.mid"), ogg()]);
    assert.equal(lyricsOnly.vocals, null);
    assert.deepEqual(lyricsOnly.otherTracks.tracks.map((track) => track.name), ["PART VOCALS"], "unread vocals are kept");
    const lyricsRecord = migrateRecord(createSongFromImport(lyricsOnly));
    const lyricsOut = parseMidi(exportNotesFile(lyricsRecord.versions.find((version) => version.source === "imported-chart").chart.text, lyricsRecord, 0).data);
    assert.deepEqual([...lyricsOut.tracks.find((track) => track.name === "PART VOCALS").body], [...wordsOnly]);

    // A track name written after a bracketed text ([ENHANCED_OPENS]) is still the name.
    const named = (name, body) => [0, 0xff, 0x03, 16, ...Buffer.from("[ENHANCED_OPENS]"), 0, 0xff, 0x03, name.length, ...Buffer.from(name), ...body, 0, 0xff, 0x2f, 0];
    const notesBody = [0, 0x90, 96, 100, 0x83, 0x60, 0x80, 96, 0];
    const tempo = [0, 0xff, 0x51, 3, 0x07, 0xa1, 0x20, 0, 0xff, 0x2f, 0];
    const mtrk = (body) => [...Buffer.from("MTrk"), 0, 0, (body.length >> 8) & 255, body.length & 255, ...body];
    const bracketed = new Uint8Array([...Buffer.from("MThd"), 0, 0, 0, 6, 0, 1, 0, 4, 1, 0xe0,
      ...mtrk(tempo), ...mtrk(named("PART GUITAR", notesBody)), ...mtrk(named("PART BASS", notesBody)), ...mtrk(named("PART DRUMS", notesBody))]);
    const bracketChart = parser.parseChart((await importSongFolder([songFile(bracketed, "notes.mid"), ogg()])).chartText);
    assert.deepEqual([Object.keys(bracketChart.tracks), Object.keys(bracketChart.bassTracks), Object.keys(bracketChart.drumTracks)], [["expert"], ["expert"], ["expert"]]);

    // UTF-16 files are read by their byte-order mark; song.ini's delay is the
    // chart's offset, as the games read it.
    const utf16 = (text, bigEndian) => {
      const bytes = Buffer.from(text, "utf16le");
      if (bigEndian) bytes.swap16();
      return Buffer.concat([Buffer.from(bigEndian ? [0xfe, 0xff] : [0xff, 0xfe]), bytes]);
    };
    for (const bigEndian of [false, true]) {
      const opened = await importSongFolder([
        songFile(utf16(chartOf(["0 = B 120000"], { ExpertSingle: ["0 = N 0 0"] }, { name: "Canción" }), bigEndian), "notes.chart"),
        songFile(utf16("[song]\nname = Canción\ndelay = 250\n", bigEndian), "song.ini"), ogg()]);
      assert.equal(opened.meta.title, "Canción", `UTF-16 ${bigEndian ? "BE" : "LE"}`);
      assert.equal(parser.parseChart(opened.chartText).song.offset, 0.25, "song.ini delay becomes the chart offset");
    }
    const bom = await importSongFolder([songFile(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(chartOf(["0 = B 120000"], { ExpertSingle: ["0 = N 0 0"] }))]), "notes.chart"), ogg()]);
    assert.equal(parser.parseChart(bom.chartText).tracks.expert.notes.length, 1, "a UTF-8 BOM is skipped");

    // A generated guitar take in the imported chart's place keeps what the app
    // doesn't edit: other tracks, moved by time, the hand-made sections, and
    // the [Song] lines.
    const keyboardLines = Array.from({ length: 200000 }, (_, index) => `${index * 4} = N 0 0`);
    const human = chartOf(["0 = B 120000"], { ExpertSingle: ["480 = N 0 0"], ExpertDoubleGuitar: ["480 = N 1 0"], ExpertKeyboard: keyboardLines },
      { song: ['  Genre = "Metal"', '  Album = "Kept Album"'], events: ['0 = E "section Intro"', '480 = E "crowd_clap"'] });
    const generatedTake = chartOf(["0 = B 60000"], { ExpertSingle: ["96 = N 2 0"] }, { resolution: 192, events: ['0 = E "section Made Up"'] });
    const replaced = buildFinalChartVersion({
      versions: [{ id: "original", source: "imported-chart", settings: { difficulty: "expert" }, chart: { text: human } },
        { id: "gen", source: "generated", settings: { difficulty: "expert" }, chart: { text: generatedTake } }],
      slots: { expert: "gen" },
    }).finalVersion.chart.text;
    const final = parser.parseChart(replaced);
    assert.equal(final.tracks.expert.notes[0].tick, 96, "the generated take is the guitar");
    assert.match(replaced, /\[ExpertDoubleGuitar\]\n\{\n {2}96 = N 1 0\n\}/, "another track moves onto the take's beat map");
    assert.match(replaced, /\[ExpertKeyboard\]/, "a long track is carried over");
    assert.match(replaced, /section Made Up/, "the generated take's sections win");
    assert.match(replaced, /96 = E "crowd_clap"/);
    assert.doesNotMatch(replaced, /section Intro/, "the imported chart's sections give way to the source take's");
    assert.match(replaced, /Genre = "Metal"/);
    assert.match(replaced, /Album = "Kept Album"/);
    assert.match(replaced, /Resolution = 192/);

    // A generated take with no sections: the imported chart's come, moved by time.
    const bareGenerated = chartOf(["0 = B 60000"], { ExpertSingle: ["96 = N 2 0"] }, { resolution: 192 });
    const bareReplaced = buildFinalChartVersion({
      versions: [{ id: "original", source: "imported-chart", settings: { difficulty: "expert" }, chart: { text: human } },
        { id: "gen", source: "generated", settings: { difficulty: "expert" }, chart: { text: bareGenerated } }],
      slots: { expert: "gen" },
    }).finalVersion.chart.text;
    assert.match(bareReplaced, /section Intro/, "no sections in the source take: the imported chart's");
    assert.match(bareReplaced, /96 = E "crowd_clap"/);

    // The Expert take gives the sections even when an imported difficulty sits in a lower slot.
    const sameGrid = chartOf(["0 = B 120000"], { ExpertSingle: ["480 = N 2 0"] }, { events: ['0 = E "section Made Up"'] });
    const mixedSlots = buildFinalChartVersion({
      versions: [{ id: "original", source: "imported-chart", settings: { difficulty: "expert" }, chart: { text: human } },
        { id: "gen", source: "generated", settings: { difficulty: "expert" }, chart: { text: sameGrid } }],
      slots: { expert: "gen", hard: "guitar_imported_expert" },
    }).finalVersion.chart.text;
    assert.match(mixedSlots, /section Made Up/, "a generated Expert beside an imported lower slot: its sections");
    assert.doesNotMatch(mixedSlots, /section Intro/);
    assert.match(mixedSlots, /Genre = "Metal"/, "the imported chart's [Song] lines still come along");
    assert.match(mixedSlots, /\[ExpertKeyboard\]/, "and its other tracks");
  }

  // A notes.mid export: a solo ended with any spelling the games read, and a
  // BEAT track that runs to the end of the vocals too.
  {
    const { chartToMidi } = await import("../shared/chartMidi.js");
    const { midiToChart } = await import("../src/lib/chart/midiChart.js");
    const base = chartWriter.writeChartText([[0, 0, 0], [192, 1, 0], [384, 2, 0]], { syncLines: ["0 = B 120000"] }).text;
    for (const end of ["soloend", "solo_end", "SoloEnd"]) {
      const text = base.replace("[ExpertSingle]\n{\n", `[ExpertSingle]\n{\n  0 = E solo\n  384 = E ${end}\n`);
      const back = midiToChart(chartToMidi(text).bytes).chartText;
      assert.match(back, /^\s*0 = E solo\s*$/m, `a solo ended by ${end} is kept`);
      assert.match(back, /^\s*384 = E soloend\s*$/m);
    }
    // The tracks of a MIDI file: { name, body }.
    const midiTracks = (bytes) => {
      const out = [];
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      for (let at = 14; at + 8 <= bytes.length;) {
        const length = view.getUint32(at + 4);
        const body = bytes.subarray(at + 8, at + 8 + length);
        const name = body[1] === 0xff && body[2] === 0x03 ? new TextDecoder().decode(body.subarray(4, 4 + body[3])) : "";
        out.push({ name, body });
        at += 8 + length;
      }
      return out;
    };
    const { midiTrackEnd } = await import("../shared/chartMidi.js");
    const vocals = { resolution: 192, lines: [{ id: "lead", notes: [[192, 96, 60, "la"], [7680, 192, 62, "lo"]], phrases: [[192, 7680]], star: [], percussion: [] }] };
    const beat = midiTracks(chartToMidi(base, { vocals, beat: true }).bytes).find((track) => track.name === "BEAT");
    assert.ok(beat, "a BEAT track is written");
    assert.ok(midiTrackEnd(beat.body) >= 7680, "the BEAT track runs to the vocals' end");
  }

  console.log("chart interoperability fixtures passed (raw metadata, no C-style escapes, back-to-back solos, star power, note types kept, kept parts)");
})().catch((error) => {
  console.error(error.stack || error.message || error);
  process.exitCode = 1;
});
