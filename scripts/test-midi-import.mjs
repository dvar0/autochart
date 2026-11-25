// A song's notes.mid imported as .chart text (src/lib/chart/midiChart.js),
// read by YARG.Core next to the notes.mid it came from: every instrument,
// difficulty, note, phrase, tempo and section must load the same from both.
// Each case is two folders with the same song.ini, one holding the notes.mid
// and one the converted notes.chart (the song.ini's delay is the .chart's
// Offset, and its hopo and sustain settings are used up by the conversion).
//
//   npm run test:midi-import
//   MIDI_IMPORT_SAMPLE=/path/song[,/path/other] npm run test:midi-import
//
// The synthetic songs are the export test's chart written as a notes.mid; a
// sample is a song folder with a notes.mid. Needs .NET 10 and a YARG.Core
// checkout (scripts/yarg-engine/FORMAT.md: the harness's --core,
// AUTOCHART_YARG_CORE_PATH, or the default location).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chartToMidi } from "../shared/chartMidi.js";
import { buildSongIni } from "../shared/songIni.js";
import { readMidiVocals } from "../src/lib/chart/vocals.js";
import { midiToChart } from "../src/lib/chart/midiChart.js";
import { parseChart } from "../src/lib/chart/parseChart.js";
import { sectionsFromDoc } from "../src/pages/generate/edit/editRegions.js";
import { importSongFolder, parseSongIni } from "../src/services/songImport.js";
import { INSTRUMENTS, TIME_TOLERANCE, chords, compare, syntheticChart } from "./test-midi-export.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
// What the conversion uses up: the .chart has an Offset, and reads with the
// games' default HOPO and sustain rules.
const CONVERTED_KEYS = new Set(["delay", "sustain_cutoff_threshold", "hopo_frequency", "hopofreq", "eighthnote_hopo"]);

// ---------- folders ----------

const iniKey = (line) => line.split("=")[0].trim().toLowerCase();

// Both folders' song.ini: the harness can't measure audio, so it needs a length.
function writeFolders(root, name, { midi, iniText }) {
  const lines = iniText.split(/\r?\n/);
  if (!lines.some((line) => iniKey(line) === "song_length")) lines.push("song_length = 600000");
  if (!lines.some((line) => /^\[song\]$/i.test(line.trim()))) lines.unshift("[song]");
  const ini = parseSongIni(lines.join("\n"));
  const { chartText } = midiToChart(midi, { ini });
  assert.ok(chartText, `${name}: the notes.mid has notes`);
  const dirs = { mid: path.join(root, name, "mid"), chart: path.join(root, name, "chart") };
  for (const [kind, dir] of Object.entries(dirs)) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, kind === "mid" ? "notes.mid" : "notes.chart"), kind === "mid" ? midi : chartText);
    const kept = kind === "mid" ? lines : lines.filter((line) => !CONVERTED_KEYS.has(iniKey(line)));
    fs.writeFileSync(path.join(dir, "song.ini"), kept.join("\n"));
    fs.writeFileSync(path.join(dir, "song.ogg"), "");
  }
  return { dirs, chartText };
}

// ---------- comparing ----------

// What a .chart holds differently from the notes.mid it came from, for the same notes.
function expectedDifference([at, a, b], lastSection) {
  // The .chart keeps the song events it supports and the MIDI keeps its own text.
  if (/\.textEvents/.test(at)) return true;
  // A .chart tempo is in thousandths of a BPM (half a thousandth off at most), and YARG's dump holds BPM as a 32-bit float.
  const tempo = at.match(/syncTrack\.tempos\[\d+\]\.(secondsPerBeat|beatsPerMinute|milliBeatsPerMinute)$/);
  if (tempo) {
    const seconds = (value) => ({ secondsPerBeat: value, beatsPerMinute: 60 / value, milliBeatsPerMinute: 60000 / value })[tempo[1]];
    return Math.abs(seconds(a) - seconds(b)) <= (0.03 / (60 / seconds(a)) ** 2) * 1.01 + seconds(a) * 1.2e-7;
  }
  // The MIDI's BEAT track marks its own beats; a .chart's come from its tempo and time signatures.
  if (/^syncTrack\.(strong)?[bB]eatlines/.test(at)) return true;
  // A MIDI solo stops before its last tick and a .chart's holds it, so the .chart's is a tick shorter.
  if (/\.phrases\[\d+\]\.tickLength$/.test(at) && a === b + 1) return true;
  if (/\.phrases\[\d+\]\.timeLength$/.test(at) && a > b && a - b < 0.01) return true;
  // The last section runs to the song's end, which the MIDI's other tracks can push later.
  if (at.startsWith(lastSection) && /Length$/.test(at) && a > b) return true;
  return false;
}

// The MIDI's versus phrases (face-off, marks 105 and 106) are left out of the
// .chart: no game mode plays them.
const VERSUS_PHRASES = new Set([4, 5]);
function withoutVersus(tracks) {
  const out = {};
  for (const [instrument, difficulties] of Object.entries(tracks)) {
    out[instrument] = Object.fromEntries(Object.entries(difficulties).map(([difficulty, data]) => [
      difficulty, { ...data, phrases: (data.phrases || []).filter((phrase) => !VERSUS_PHRASES.has(phrase.type)) },
    ]));
  }
  return out;
}

function checkCase(name, { chart, mid }) {
  assert.ok(chart?.ok, `${name}: YARG read the notes.chart: ${chart?.error}`);
  assert.ok(mid?.ok, `${name}: YARG read the notes.mid: ${mid?.error}`);
  const diffs = [];
  compare(mid.syncTrack, chart.syncTrack, "syncTrack", diffs);
  compare(chords(withoutVersus(mid.tracks)), chords(chart.tracks), "tracks", diffs);
  compare(mid.song.sections, chart.song.sections, "sections", diffs);
  const unexpected = diffs.filter((diff) => !expectedDifference(diff, `sections[${mid.song.sections.length - 1}].`));
  const byPath = new Map();
  for (const diff of unexpected) {
    const key = diff[0].replace(/\[\d+\]/g, "[]");
    if (!byPath.has(key)) byPath.set(key, []);
    byPath.get(key).push(diff);
  }
  for (const [key, list] of byPath) {
    console.log(`  ${name}: ${list.length} x ${key}`);
    for (const [at, a, b] of list.slice(0, 3)) console.log(`      ${at}: mid ${JSON.stringify(a)} chart ${JSON.stringify(b)}`);
  }
  const notes = Object.entries(mid.tracks).flatMap(([instrument, difficulties]) => Object.entries(difficulties)
    .filter(([, data]) => data.notes?.length).map(([difficulty, data]) => `${instrument} ${difficulty} ${data.notes.length}`));
  return { difficulties: notes.length, unexpected: unexpected.length };
}

// ---------- the app's import ----------

// importSongFolder on the notes.mid alone gives the converted chart's notes.
async function checkImport(name, dir, chartText) {
  const file = (fileName, data) => new File([data], fileName);
  const midBytes = fs.readFileSync(path.join(dir, "notes.mid"));
  const files = [file("notes.mid", midBytes), file("song.ini", fs.readFileSync(path.join(dir, "song.ini"))), file("song.ogg", "OggS")];
  let midVocals = null;
  try {
    midVocals = readMidiVocals(new Uint8Array(midBytes));
  } catch {
    midVocals = null;
  }
  const imported = await importSongFolder(files);
  assert.equal(imported.chartText, chartText, `${name}: the import's chart is the conversion`);
  if (midVocals) assert.ok(imported.vocals, `${name}: the notes.mid's vocals come in`);
  const parsed = parseChart(imported.chartText);
  const counts = [
    ...Object.entries(parsed.tracks).filter(([, track]) => track.notes.length).map(([difficulty, track]) => `guitar ${difficulty} ${track.notes.length}`),
    ...Object.entries(parsed.drumTracks).map(([difficulty, track]) => `drums ${difficulty} ${track.notes.length}`),
    ...Object.entries(parsed.bassTracks).map(([difficulty, track]) => `bass ${difficulty} ${track.notes.length}`),
  ];
  assert.ok(counts.length, `${name}: the imported chart has notes`);
  // A song with no guitar opens on an empty guitar part; what it has stays.
  if (!Object.keys(parsed.tracks).length) {
    assert.equal(imported.track.notes.length, 0, `${name}: the guitar track is empty, not missing`);
    assert.equal(imported.track.tempoMap.segments.length, Math.max(1, parseChart(chartText).sync.bpms.length), `${name}: the empty guitar track keeps the tempo map`);
    assert.equal(imported.meta.noteCount, 0, `${name}: the guitar counts no notes`);
    assert.ok(imported.meta.durationSec > 0, `${name}: the song still has a length`);
  }
  return counts;
}

// ---------- synthetic notes.mid files ----------

// A notes.mid from tracks of { name, events: [{ tick, on|off: key, channel, velocity } | { tick, text }] },
// after a tempo track, for the situations chartToMidi never writes.
function midiBytes(tracks, division = 480) {
  const vlq = (value) => {
    const bytes = [value & 0x7f];
    for (let rest = value >> 7; rest > 0; rest >>= 7) bytes.unshift((rest & 0x7f) | 0x80);
    return bytes;
  };
  const chunk = (events) => {
    const sorted = events.map((event, index) => ({ ...event, index })).sort((a, b) => a.tick - b.tick || a.index - b.index);
    const body = [];
    let last = 0;
    for (const event of sorted) {
      body.push(...vlq(event.tick - last));
      last = event.tick;
      if (event.text !== undefined) {
        const text = Buffer.from(event.text);
        body.push(0xff, event.meta ?? 0x01, ...vlq(text.length), ...text);
      } else if (event.tempo) {
        body.push(0xff, 0x51, 3, (event.tempo >> 16) & 255, (event.tempo >> 8) & 255, event.tempo & 255);
      } else {
        const on = event.on !== undefined;
        body.push((on ? 0x90 : 0x80) | (event.channel ?? 0), on ? event.on : event.off, event.velocity ?? (on ? 100 : 0));
      }
    }
    body.push(0, 0xff, 0x2f, 0);
    return Buffer.concat([Buffer.from("MTrk"), Buffer.from([(body.length >>> 24) & 255, (body.length >>> 16) & 255, (body.length >>> 8) & 255, body.length & 255]), Buffer.from(body)]);
  };
  const all = [{ events: [{ tick: 0, tempo: 500000 }] }, ...tracks.map(({ name, events }) => ({ events: [{ tick: 0, meta: 0x03, text: name }, ...events] }))];
  const header = Buffer.from([0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 1, 0, all.length, division >> 8, division & 255]);
  return new Uint8Array(Buffer.concat([header, ...all.map(({ events }) => chunk(events))]));
}

// A note: its on and off at `tick` and `tick + length`.
const note = (key, tick, length = 0, channel = 0, velocity = 100) => [{ tick, on: key, channel, velocity }, { tick: tick + length, off: key, channel }];
const drumNotes = [note(96, 0), note(97, 480), note(98, 960), note(99, 1440), note(100, 1920)].flat();
const guitarNotes = [note(96, 0, 100), note(97, 480, 100), note(98, 960)].flat();
const section = (tick, text) => ({ tick, text: `[section ${text}]` });
const iniText = (extra = "") => `[song]\nname = Synthetic\nartist = Autochart\n${extra}`;

// What each case has to show, with the song.ini it reads with.
const SYNTHETIC = [
  ["drums-only", { tracks: [{ name: "PART DRUMS", events: drumNotes }] }],
  ["drums-and-vocals", { tracks: [{ name: "PART DRUMS", events: drumNotes }, { name: "PART VOCALS", events: [{ tick: 0, meta: 0x05, text: "la", }, ...note(60, 0, 240), ...note(105, 0, 480)] }] }],
  ["bass-only", { tracks: [{ name: "PART BASS", events: guitarNotes }] }],
  ["pro-drums-false", { ini: "pro_drums = False\n", tracks: [{ name: "PART DRUMS", events: drumNotes }] }],
  ["five-lane-false-stray-101", { ini: "five_lane_drums = False\n", tracks: [{ name: "PART DRUMS", events: [...drumNotes, ...note(101, 2400)] }] }],
  ["five-lane-detected", { tracks: [{ name: "PART DRUMS", events: [...drumNotes, ...note(101, 2400)] }] }],
  ["two-channels-one-key", { tracks: [{ name: "PART GUITAR", events: [...note(96, 0, 1440, 0), ...note(96, 480, 480, 1), ...note(97, 2000)] }] }],
  ["missing-note-off", { tracks: [{ name: "PART GUITAR", events: [...note(96, 0, 100), { tick: 480, on: 97, channel: 0 }, ...note(98, 960), ...note(99, 1440)] }] }],
  ["empty-duplicate-guitar-first", { tracks: [{ name: "PART GUITAR", events: [] }, { name: "PART GUITAR", events: guitarNotes }] }],
  ["empty-duplicate-guitar-last", { tracks: [{ name: "PART GUITAR", events: guitarNotes }, { name: "PART GUITAR", events: [] }, { name: "PART DRUMS", events: drumNotes }] }],
  ["quoted-section", { tracks: [{ name: "EVENTS", events: [section(0, 'Put It in "C Minor"'), section(960, "Verse")] }, { name: "PART GUITAR", events: guitarNotes }] }],
];

// ---------- main ----------

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "autochart-midi-import-"));
  try {
    const cases = [];
    for (const [name, options] of [["synthetic-192", {}], ["synthetic-480-offset", { resolution: 480, offset: 0.25 }]]) {
      const { bytes, ini } = chartToMidi(syntheticChart(options));
      const iniText = buildSongIni({ title: name, artist: "Autochart", durationSec: 600 }, { proDrums: true, ...ini });
      cases.push({ name, midi: bytes, iniText });
    }
    for (const [name, { ini = "", tracks }] of SYNTHETIC) cases.push({ name, midi: midiBytes(tracks), iniText: iniText(ini) });
    for (const [index, dir] of String(process.env.MIDI_IMPORT_SAMPLE || "").split(",").filter(Boolean).entries()) {
      const iniFile = path.join(dir, "song.ini");
      cases.push({
        name: `sample-${index + 1}`,
        midi: new Uint8Array(fs.readFileSync(path.join(dir, "notes.mid"))),
        iniText: fs.existsSync(iniFile) ? fs.readFileSync(iniFile, "utf8") : "[song]\nname = Sample",
        dir,
      });
    }
    // A section name keeps its own quotes, in the conversion and when the app reads it back.
    const quotedChart = midiToChart(midiBytes(SYNTHETIC.find(([name]) => name === "quoted-section")[1].tracks), { ini: {} }).chartText;
    const sectionTexts = parseChart(quotedChart).events.map((event) => event.text);
    assert.ok(sectionTexts.includes('section Put It in "C Minor"'), "the app's reader keeps a section's inner quotes");
    assert.equal(sectionsFromDoc({ events: parseChart(quotedChart).events }, 1920)[0].name, 'Put It in "C Minor"');
    // A notes.mid with nothing but vocals still opens, on the timing its
    // vocals carry: a normal import whose guitar part is empty.
    {
      const vocalsOnly = await importSongFolder([
        new File([midiBytes([{ name: "PART VOCALS", events: [{ tick: 0, meta: 0x05, text: "la" }, ...note(60, 0, 240), ...note(105, 0, 480)] }])], "notes.mid"),
        new File(["[song]\nname = Vox\nartist = Autochart"], "song.ini"),
        new File(["OggS"], "song.ogg"),
      ]);
      assert.ok(vocalsOnly.vocals, "vocals-only: the vocals come in");
      const voxChart = parseChart(vocalsOnly.chartText);
      assert.equal(Object.keys(voxChart.tracks).length, 0, "vocals-only: no guitar part");
      assert.ok(voxChart.sync.bpms.length >= 1, "vocals-only: the chart carries the mid's tempo");
      assert.equal(vocalsOnly.track.notes.length, 0, "vocals-only: an empty guitar track");
      assert.equal(vocalsOnly.meta.title, "Vox", "vocals-only: named from its song.ini");
      assert.ok(vocalsOnly.meta.durationSec > 0, "vocals-only: the vocals' last note gives the song a length");
    }
    await assert.rejects(importSongFolder([
      new File([midiBytes([{ name: "PART REAL_GUITAR", events: note(96, 0) }])], "notes.mid"),
      new File(["[song]\nname = Pro"], "song.ini"),
      new File(["OggS"], "song.ogg"),
    ]), /no notes Autochart can open/, "a mid with nothing the app plays is refused clearly");
    const failed = [];
    const folders = cases.map((item) => ({ ...item, ...writeFolders(root, item.name, item) }));
    const out = path.join(root, "dump");
    execFileSync(process.execPath, [
      path.join(here, "yarg-engine", "runCs.cjs"), "--charts", "--vocals", "--instruments", INSTRUMENTS,
      ...folders.flatMap(({ dirs }) => [dirs.chart, dirs.mid]), out,
    ], { stdio: ["ignore", "inherit", "inherit"] });
    const index = JSON.parse(fs.readFileSync(path.join(out, "index.json"), "utf8"));
    const byDir = new Map(index.songs.map((song) => [path.resolve(song.songDir), JSON.parse(fs.readFileSync(path.join(out, song.file), "utf8"))]));
    for (const { name, dirs, chartText } of folders) {
      const dumps = { chart: byDir.get(path.resolve(dirs.chart)), mid: byDir.get(path.resolve(dirs.mid)) };
      assert.ok(dumps.chart && dumps.mid, `${name}: both folders were read`);
      const { difficulties, unexpected } = checkCase(name, dumps);
      const counts = await checkImport(name, dirs.mid, chartText);
      if (unexpected) failed.push(name);
      else console.log(`${name}: same notes from both files (${difficulties} difficulties); imports as ${counts.join(", ")}`);
    }
    assert.deepEqual(failed, [], "the notes.chart loads like the notes.mid");
    console.log("MIDI import tests passed");
  } finally {
    if (!process.env.MIDI_IMPORT_KEEP) fs.rmSync(root, { recursive: true, force: true });
    else console.log(`kept ${root}`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
