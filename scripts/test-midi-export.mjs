// The notes.mid an export writes for a song with sung vocals
// (shared/chartMidi.js, shared/vocalsExport.js), read by YARG.Core next to
// the notes.chart the same song exports as: every instrument, difficulty,
// note, phrase, tempo and section must load the same from both, and the
// vocals part must hold the take's notes and words where the take sings them.
//
//   npm run test:midi-export
//   MIDI_EXPORT_SAMPLE=/path/song.json[,/path/other/song.json] npm run test:midi-export
//
// Needs .NET 10 and a YARG.Core checkout (scripts/yarg-engine/FORMAT.md: the
// harness's --core, AUTOCHART_YARG_CORE_PATH, or the default location).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getLyricFlags, LyricSymbolFlags } from "../src/lib/play/yarg/chart/tracks/lyrics/lyricSymbols.js";
import { exportChartMetadata } from "../shared/chartProvenance.js";
import { withPartTracks, chartTiming, importedSource, tickToMs } from "../shared/partTracks.js";
import { audioLeadInMs, delayChart, versionLeadInMs } from "../shared/projectFile.js";
import { buildSongIni } from "../shared/songIni.js";
import { exportNotesFile, exportedVocals, hasPitchedVocals } from "../shared/vocalsExport.js";

const here = path.dirname(fileURLToPath(import.meta.url));
export const INSTRUMENTS = "FiveFretGuitar,FiveFretCoopGuitar,FiveFretRhythm,FiveFretBass,Keys,ProDrums,FourLaneDrums,FiveLaneDrums";
// Seconds two readings of one tick may differ by: a MIDI tempo is whole
// microseconds a beat, a .chart's thousandths of a BPM.
export const TIME_TOLERANCE = 0.002;
// Seconds a vocal note may sound off from where the take sings it: a note
// sits on a whole tick of the chart, up to half a tick (3.6 ms at 87 BPM, 192 a beat) from it.
const AUDIO_TOLERANCE = 0.005;

// ---------- the synthetic song ----------

export function syntheticChart({ resolution = 192, offset = 0, fiveLane = false } = {}) {
  const r = resolution;
  const q = (beats) => Math.round(beats * r);
  const threshold = Math.floor(r / 3) + Math.floor(r / 192);
  const lines = { ExpertSingle: [], HardSingle: [], ExpertDoubleBass: [], ExpertDrums: [], HardDrums: [], ExpertKeyboard: [] };
  const add = (section, tick, text) => lines[section].push([tick, text]);
  // Guitar: lone notes at the HOPO threshold and one past it, the same fret
  // repeated, chord then note, forced and tap marks, opens, sustains short,
  // long and extended.
  let t = q(4);
  for (const [fret, gap] of [[0, threshold], [1, threshold], [1, threshold], [2, threshold + 1], [3, threshold - 1], [7, threshold], [0, threshold], [7, threshold]]) {
    add("ExpertSingle", t, `N ${fret} 0`);
    t += gap;
  }
  t = q(8);
  add("ExpertSingle", t, "N 0 0"); add("ExpertSingle", t, "N 1 0");
  add("ExpertSingle", t + threshold, "N 1 0");
  add("ExpertSingle", t + 2 * threshold, "N 2 0"); add("ExpertSingle", t + 2 * threshold, "N 5 0");
  add("ExpertSingle", t + 3 * threshold + 40, "N 3 0"); add("ExpertSingle", t + 3 * threshold + 40, "N 5 0");
  add("ExpertSingle", q(10), "N 4 0"); add("ExpertSingle", q(10), "N 6 0");
  add("ExpertSingle", q(10.5), "N 2 0"); add("ExpertSingle", q(10.5), "N 3 0"); add("ExpertSingle", q(10.5), "N 6 0");
  add("ExpertSingle", q(11), "N 0 10");
  add("ExpertSingle", q(12), "N 1 " + q(2)); add("ExpertSingle", q(12), "N 3 " + q(1));
  add("ExpertSingle", q(12.5), "N 2 0");
  add("ExpertSingle", q(15), "N 7 " + q(1)); add("ExpertSingle", q(15), "N 5 0");
  add("ExpertSingle", q(17), "N 0 1");
  for (let i = 0; i < 16; i += 1) add("ExpertSingle", q(20 + i / 4), `N ${i % 5} 0`);
  add("ExpertSingle", q(20), "S 2 " + q(4));
  add("ExpertSingle", q(20), "E solo"); add("ExpertSingle", q(23.75), "E soloend");
  // A tap where Hard strums the same tick.
  add("ExpertSingle", q(26), "N 1 0"); add("ExpertSingle", q(26), "N 6 0");
  add("HardSingle", q(26), "N 1 0");
  for (let i = 0; i < 8; i += 1) add("HardSingle", q(20 + i / 2), `N ${i % 4} 0`);
  add("HardSingle", q(20), "S 2 " + q(4));
  add("HardSingle", q(4), "N 0 0"); add("HardSingle", q(4) + threshold, "N 1 0");
  // Bass and keys.
  for (let i = 0; i < 12; i += 1) add("ExpertDoubleBass", q(4 + i / 3), `N ${[0, 2, 7, 1][i % 4]} ${i % 3 ? 0 : q(0.25)}`);
  add("ExpertDoubleBass", q(4), "S 2 " + q(2));
  for (let i = 0; i < 6; i += 1) add("ExpertKeyboard", q(6 + i / 2), `N ${i % 5} 0`);
  // Drums: kick and 2x kick, toms and cymbals, accents and ghosts, a fill,
  // rolls, star power.
  for (let i = 0; i < 32; i += 1) {
    const tick = q(4 + i / 2);
    add("ExpertDrums", tick, i % 2 ? "N 1 0" : "N 0 0");
    if (i % 4 === 1) add("ExpertDrums", tick, "N 32 0");
    const pad = fiveLane ? 1 + (i % 5) : 2 + (i % 3);
    add("ExpertDrums", tick, `N ${pad} 0`);
    if (i % 2 && !fiveLane) add("ExpertDrums", tick, `N ${64 + pad} 0`);
    if (i % 5 === 0) add("ExpertDrums", tick, `N ${33 + pad} 0`);
    if (i % 7 === 0) add("ExpertDrums", tick, `N ${39 + pad} 0`);
    if (i % 2 === 0) add("HardDrums", tick, `N ${pad} 0`);
    if (i % 4 === 3) { add("HardDrums", tick, `N ${pad} 0`); if (!fiveLane) add("HardDrums", tick, `N ${64 + pad} 0`); }
  }
  add("ExpertDrums", q(10), "S 64 " + q(2));
  add("ExpertDrums", q(14), "S 65 " + q(1)); add("HardDrums", q(14), "S 65 " + q(1));
  add("ExpertDrums", q(16), "S 66 " + q(1));
  add("ExpertDrums", q(4), "S 2 " + q(4));
  for (let i = 0; i < 4; i += 1) add("ExpertDrums", q(14 + i / 4), "N 3 0");
  for (let i = 0; i < 4; i += 1) add("ExpertDrums", q(16 + i / 4), "N 1 0");
  const body = (name) => [`[${name}]`, "{", ...lines[name].sort((a, b) => a[0] - b[0]).map(([tick, text]) => `  ${tick} = ${text}`), "}"];
  return [
    "[Song]", "{", '  Name = "Synthetic"', '  Artist = "Autochart"', `  Offset = ${offset}`, `  Resolution = ${r}`, "}",
    "[SyncTrack]", "{", "  0 = TS 4", "  0 = B 120000", `  ${q(8)} = B 152333`, `  ${q(16)} = TS 3 3`, `  ${q(17.5)} = B 87500`, `  ${q(24)} = TS 4`, "}",
    "[Events]", "{", `  ${q(4)} = E "section Intro"`, `  ${q(12)} = E "section Verse 1"`, `  ${q(30)} = E "end"`, "}",
    ...Object.keys(lines).flatMap(body), "",
  ].join("\n");
}

const b480 = (beats) => Math.round(beats * 480);
const sungLine = (id, notes, phrases, star = []) => ({ id, notes, percussion: [], phrases, star });

// A vocals take charted on its own beat map (100 BPM, 480 ticks a beat):
// words, a hyphenated word, a slide, a spoken word, a phrase and star power.
// `offset` is the take's own delay in seconds.
function syntheticVocals({ offset = 0, lines = null } = {}) {
  const b = b480;
  const notes = [
    [b(4), b(0.5), 60, "Hel-"], [b(4.5), b(0.5), 62, "lo"], [b(5), b(0.5), 64, "big"], [b(5.5), b(0.25), 65, "+"],
    [b(6), b(1), 67, "world"], [b(8), b(0.5), -1, "Talk"], [b(8.5), b(0.5), 59, "sing"], [b(10), b(0.5), 30, "low"],
    [b(14), b(0.5), 55, "late"], [b(14.5), b(1), 57, "line"],
  ];
  return {
    format: 1, source: "generated", resolution: 480, offset,
    sync: { bpms: [{ tick: 0, bpm: 100 }], timeSignatures: [{ tick: 0, numerator: 4, denominator: 4 }] },
    lines: lines || [sungLine("lead", notes, [[b(4), b(7)]], [[b(4), b(3)]])],
  };
}

// The lead is silent from beat 12: harm2 sings there with harm3, and harm2
// also sings along with the lead.
function harmonyLines({ lead = true } = {}) {
  const b = b480;
  const harm2 = sungLine("harm2", [[b(4), b(1), 55, "ooh"], [b(5), b(1), 57, "aah"], [b(12), b(1), 59, "high"], [b(13), b(1), 60, "up"]], [[b(4), b(3)], [b(12), b(3)]]);
  const harm3 = sungLine("harm3", [[b(12), b(1), 52, "low"], [b(13), b(1), 50, "down"]], [[b(12), b(3)]]);
  const leadLine = sungLine("lead", [[b(4), b(1), 64, "one"], [b(5), b(1), 66, "two"]], [[b(4), b(3)]]);
  return lead ? [leadLine, harm2, harm3] : [harm2, harm3];
}

// A spoken note with no word, between sung ones.
function wordlessTalkyLines() {
  const b = b480;
  return [sungLine("lead", [[b(4), b(1), 60, "a"], [b(5), b(1), -1, ""], [b(6), b(1), 62, "b"], [b(7), b(1), null, ""], [b(8), b(1), 64, "c"]], [[b(4), b(5)]])];
}

// A record whose vocals slots hold `take`; `leadInMs` is the take's lead-in.
function recordWith(vocals, { leadInMs = 0, ...part } = {}) {
  return { parts: { vocals: { slots: { expert: "take" }, takes: [{ id: "take", vocals, meta: leadInMs ? { leadInSilenceMs: leadInMs } : {} }], ...part } } };
}

function syntheticRecord() {
  return recordWith(syntheticVocals());
}

// ---------- a real project's export ----------

function projectExport(songJson) {
  const song = JSON.parse(fs.readFileSync(songJson, "utf8"));
  const versions = Array.isArray(song.versions) ? song.versions : [];
  const version = versions.find((v) => v.id === song.settings?.activeVersionId && v.chart?.text) || versions.find((v) => v.chart?.text);
  if (!version) return null;
  const takeLeadInMs = versionLeadInMs(version);
  const merged = withPartTracks(version.chart.text, song, takeLeadInMs);
  const exported = exportChartMetadata({ ...version, chart: { ...version.chart, text: merged.chartText } }, song.meta, versions, merged.parts);
  const leadInMs = audioLeadInMs(song, version);
  return {
    chartText: delayChart(exported.chartText, leadInMs - takeLeadInMs).chartText,
    record: song,
    leadInMs,
    proDrums: merged.parts.drums.difficulties.length > 0 && !merged.parts.drums.orange,
  };
}

// ---------- what a MIDI shares ----------

// The chart as a MIDI can hold it: what a MIDI keeps once for all
// difficulties (star power, solos, drum fills, tom marks) is the hardest
// difficulty's in each, and a roll lane is Expert's (and Hard's, where Hard
// had it too). The notes.mid must load exactly like this.
function sharedAsMidi(chartText) {
  const lines = chartText.split("\n");
  const sections = new Map();
  let name = null;
  lines.forEach((line, index) => {
    const header = line.trim().match(/^\[(.+)\]$/);
    if (header) {
      name = header[1];
      sections.set(name, { header: index, body: [] });
    } else if (name && /^\s*\d+\s*=/.test(line)) sections.get(name).body.push(line.trim());
  });
  const order = ["Expert", "Hard", "Medium", "Easy"];
  const out = new Map([...sections].map(([key, value]) => [key, [...value.body]]));
  for (const suffix of ["Single", "DoubleGuitar", "DoubleRhythm", "DoubleBass", "Keyboard", "Drums"]) {
    const present = order.filter((difficulty) => sections.has(`${difficulty}${suffix}`));
    if (!present.length) continue;
    const body = (difficulty) => sections.get(`${difficulty}${suffix}`).body;
    const kinds = suffix === "Drums"
      ? [[/= S 2 /], [/= E solo(end)?$/], [/= S 64 /]]
      : [[/= S 2 /], [/= E solo(end)?$/]];
    for (const [pattern] of kinds) {
      const from = present.find((difficulty) => body(difficulty).some((line) => pattern.test(line)));
      const shared = from ? body(from).filter((line) => pattern.test(line)) : [];
      for (const difficulty of present) out.set(`${difficulty}${suffix}`, [...out.get(`${difficulty}${suffix}`).filter((line) => !pattern.test(line)), ...shared]);
    }
    if (suffix !== "Drums") {
      for (const difficulty of present) out.set(`${difficulty}${suffix}`, cutOverlaps(out.get(`${difficulty}${suffix}`)));
      continue;
    }
    for (const kind of [65, 66]) {
      const pattern = new RegExp(`= S ${kind} `);
      const expert = present.includes("Expert") ? body("Expert").filter((line) => pattern.test(line)) : [];
      const hard = present.includes("Hard") ? body("Hard").filter((line) => pattern.test(line)).map((line) => line.split(" ")[0]) : [];
      for (const difficulty of present) {
        const keep = difficulty === "Expert" ? expert : difficulty === "Hard" ? expert.filter((line) => hard.includes(line.split(" ")[0])) : [];
        out.set(`${difficulty}Drums`, [...out.get(`${difficulty}Drums`).filter((line) => !pattern.test(line)), ...keep]);
      }
    }
    // Toms and cymbals: the hardest difficulty's, at each tick and pad.
    const cymbal = new Map();
    for (const difficulty of present) {
      const at = new Map();
      for (const line of body(difficulty)) {
        const [tick, , kind, lane] = line.split(/\s+/);
        if (kind !== "N") continue;
        if (!at.has(tick)) at.set(tick, new Set());
        at.get(tick).add(Number(lane));
      }
      for (const [tick, lanes] of at) {
        for (const pad of [2, 3, 4]) {
          if (lanes.has(pad) && !cymbal.has(`${tick}|${pad}`)) cymbal.set(`${tick}|${pad}`, lanes.has(64 + pad));
        }
      }
    }
    for (const difficulty of present) {
      const list = out.get(`${difficulty}Drums`).filter((line) => !/= N 6[678] /.test(line));
      const notes = new Set(list.map((line) => line.split(/\s+/)).filter((p) => p[2] === "N").map((p) => `${p[0]}|${p[3]}`));
      for (const [key, isCymbal] of cymbal) {
        const [tick, pad] = key.split("|");
        if (isCymbal && notes.has(key)) list.push(`${tick} = N ${64 + Number(pad)} 0`);
      }
      out.set(`${difficulty}Drums`, list);
    }
  }
  const text = [];
  for (const [key, body] of out) {
    if (key === "Song") {
      text.push(`[${key}]`, "{", ...lines.slice(sections.get(key).header + 2).filter((line, i, all) => all.slice(0, i).every((l) => l.trim() !== "}") && line.trim() !== "}"), "}");
      continue;
    }
    const sorted = [...body].map((line, index) => ({ line, index, tick: Number(line.split(" ")[0]) }))
      .sort((a, b) => a.tick - b.tick || a.index - b.index).map((item) => `  ${item.line}`);
    text.push(`[${key}]`, "{", ...sorted, "}");
  }
  return text.join("\n") + "\n";
}

// A MIDI note ends where the next one on its key starts: a sustain running
// past a later note on the same fret stops there.
function cutOverlaps(body) {
  const next = new Map();
  const notes = body.map((line) => line.match(/^(\d+) = N ([0-47]) (\d+)$/));
  const order = notes.map((match, index) => index).filter((index) => notes[index]).sort((a, b) => Number(notes[b][1]) - Number(notes[a][1]));
  const cut = [...body];
  for (const index of order) {
    const [, tick, lane, length] = notes[index];
    const later = next.get(lane);
    if (later != null && later > Number(tick) && Number(tick) + Number(length) > later) cut[index] = `${tick} = N ${lane} ${later - Number(tick)}`;
    next.set(lane, Number(tick));
  }
  return cut;
}

// ---------- folders ----------

function writeFolders(root, name, { chartText, record, leadInMs, proDrums = true }) {
  const out = {};
  for (const midi of [false, true]) {
    const file = exportNotesFile(midi ? chartText : sharedAsMidi(chartText), record, leadInMs, { midi });
    assert.equal(file.name, midi ? "notes.mid" : "notes.chart", `${name}: the export picks ${file.name}`);
    const dir = path.join(root, name, midi ? "mid" : "chart");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, file.name), file.data);
    fs.writeFileSync(path.join(dir, "song.ini"), buildSongIni({ title: name, artist: "Autochart", durationSec: 600 }, { proDrums, ...file.ini }));
    fs.writeFileSync(path.join(dir, "song.ogg"), "");
    out[midi ? "mid" : "chart"] = dir;
  }
  return out;
}

// ---------- comparing ----------

export function compare(a, b, at, diffs) {
  if (typeof a === "number" && typeof b === "number") {
    const key = at.split(".").pop();
    const ok = /time/i.test(key) ? Math.abs(a - b) <= TIME_TOLERANCE
      : /bpm|secondsPerBeat|beatsPerMinute/i.test(key) ? Math.abs(a - b) <= Math.abs(a) * 1e-6
        : a === b;
    if (!ok) diffs.push([at, a, b]);
    return;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) diffs.push([`${at}.length`, a.length, b.length]);
    for (let i = 0; i < Math.min(a.length, b.length); i += 1) compare(a[i], b[i], `${at}[${i}]`, diffs);
    return;
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (!(key in a) || !(key in b)) diffs.push([`${at}.${key}`, key in a ? "present" : "missing", key in b ? "present" : "missing"]);
      else compare(a[key], b[key], `${at}.${key}`, diffs);
    }
    return;
  }
  if (a !== b) diffs.push([at, a, b]);
}

// What a MIDI holds that its .chart doesn't, or holds otherwise.
function expectedDifference([at, a, b]) {
  // The MIDI's own text marks are track text events.
  if (/\.textEvents/.test(at)) return true;
  // A MIDI tempo is whole microseconds a beat: a beat's length is off by half a microsecond at most.
  const tempo = at.match(/syncTrack\.tempos\[\d+\]\.(secondsPerBeat|beatsPerMinute|milliBeatsPerMinute)$/);
  if (tempo) {
    const seconds = (value) => ({ secondsPerBeat: value, beatsPerMinute: 60 / value, milliBeatsPerMinute: 60000 / value })[tempo[1]];
    // (plus what a 32-bit BPM loses)
    return Math.abs(seconds(a) - seconds(b)) <= 0.5e-6 + 5e-8;
  }
  // A sustain under SUSTAIN_CUTOFF ticks is a plain note.
  if (/\.notes\[\d+\]\[\d+\]\.(tickLength|timeLength)$/.test(at) && b === 0 && (at.endsWith("timeLength") ? a < 0.01 : a < 2)) return true;
  // A solo holds the note on its last tick: the MIDI's is a tick longer.
  if (/\.phrases\[\d+\]\.tickLength$/.test(at) && b === a + 1) return true;
  if (/\.phrases\[\d+\]\.timeLength$/.test(at) && b > a && b - a < 0.01) return true;
  return false;
}

// A difficulty's notes as chords of single notes in pad or fret order: which
// note of a chord YARG makes the parent depends on reading order.
const LINKS = new Set(["childNotes", "parent", "nextNote", "previousNote", "_originalNextNote", "_originalPreviousNote", "_padMask", "noteMask"]);
export function chords(tracks) {
  const out = {};
  for (const [instrument, difficulties] of Object.entries(tracks)) {
    out[instrument] = {};
    for (const [difficulty, data] of Object.entries(difficulties)) {
      const notes = (data.notes || []).map((note) => [note, ...note.childNotes]
        .map((member) => Object.fromEntries(Object.entries(member).filter(([key]) => !LINKS.has(key))))
        .sort((a, b) => (a.fret ?? a.pad) - (b.fret ?? b.pad)));
      // A difficulty with no notes may still list the MIDI's shared phrases.
      const phrases = notes.length ? [...(data.phrases || [])].sort((a, b) => a.tick - b.tick || a.type - b.type) : [];
      out[instrument][difficulty] = { ...data, notes, phrases };
    }
  }
  return out;
}

// A vocals part's notes as [seconds, pitch], by time: the notes' tempo-map
// time plus the song.ini delay is when they sound in the audio. `group` is
// "vocals" (PART VOCALS) or "harmony" (HARM1-3, by `index`).
function vocalsOf(dump, delay, group = "vocals", index = 0) {
  const out = [];
  const add = (note) => { out.push([note.time + delay, note.pitch]); for (const child of note.childNotes || []) add(child); };
  for (const phrase of dump.song?.[group]?.[index]?.phrases || []) {
    for (const note of phrase.note.childNotes) add(note);
  }
  return out.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
}

function lyricsOf(dump) {
  // A slide's lyric in a MIDI is empty: nothing shows for it.
  return (dump.song?.lyrics || []).flatMap((phrase) => phrase.lyrics.filter((lyric) => lyric.text).map((lyric) => [lyric.tick, lyric.text]));
}

// ---------- what the take sings ----------

// Seconds of a tick on the take's own tempo map (BPM list, 120 without one;
// a map that starts late plays its first tempo from the start).
function takeSeconds(vocals, tick) {
  const resolution = Number(vocals.resolution) || 192;
  const bpms = (vocals.sync?.bpms || []).filter((item) => item.bpm > 0).sort((x, y) => x.tick - y.tick);
  if (!bpms.length) bpms.push({ tick: 0, bpm: 120 });
  let seconds = 0;
  let at = 0;
  let bpm = bpms[0].bpm;
  for (const next of bpms) {
    if (next.tick >= tick) break;
    seconds += ((next.tick - at) * 60) / (bpm * resolution);
    at = next.tick;
    bpm = next.bpm;
  }
  return seconds + ((tick - at) * 60) / (bpm * resolution);
}

// The take the vocals slots hold: { vocals, leadInMs }.
function slottedTake(record) {
  const part = record.parts.vocals;
  const slots = part.slots || { expert: "vocals_imported" };
  for (const difficulty of ["expert", "hard", "medium", "easy"]) {
    const id = slots[difficulty];
    if (id === "vocals_imported" && part.imported) return { vocals: part.imported, leadInMs: importedSource(record)?.leadInMs || 0 };
    const take = (part.takes || []).find((item) => item.id === id);
    if (take?.vocals) return { vocals: take.vocals, leadInMs: versionLeadInMs(take) };
  }
  return null;
}

// What a line sings, as [seconds in the audio, pitch] (-1 for spoken): its
// time on the take's tempo map, plus the take's offset and the lead-in the
// export added. A note that would sit before the chart starts (its time less
// the chart's offset) isn't exported.
function sungBy(line, take, leadInMs, chartOffset) {
  const out = [];
  for (const [tick, , pitch, lyric] of line.notes) {
    const audio = takeSeconds(take.vocals, tick) + (Number(take.vocals.offset) || 0) + (leadInMs - take.leadInMs) / 1000;
    if (audio - chartOffset < -0.0005) continue;
    let key = -1;
    // A lyric marked "#" or "^" is spoken, whatever its pitch.
    const spoken = getLyricFlags(String(lyric ?? "")) & LyricSymbolFlags.NonPitched;
    if (pitch != null && pitch >= 0 && !spoken) {
      key = Math.round(pitch);
      while (key < 36) key += 12;
      while (key > 84) key -= 12;
    }
    out.push([audio, key]);
  }
  return out.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
}

function sameSung(name, label, loaded, expected) {
  assert.equal(loaded.length, expected.length, `${name}: ${label}: ${loaded.length} notes loaded, ${expected.length} sung`);
  expected.forEach(([time, pitch], i) => {
    assert.equal(loaded[i][1], pitch, `${name}: ${label}: note ${i} pitch`);
    assert.ok(Math.abs(loaded[i][0] - time) <= AUDIO_TOLERANCE, `${name}: ${label}: note ${i} sounds at ${loaded[i][0].toFixed(3)} s, the take sings it at ${time.toFixed(3)} s`);
  });
}

function checkCase(name, dumps, input, expectedVocals, delay) {
  const { chartText } = input;
  const { chart, mid } = dumps;
  assert.ok(chart.ok, `${name}: YARG read the notes.chart: ${chart.error}`);
  assert.ok(mid.ok, `${name}: YARG read the notes.mid: ${mid.error}`);
  const diffs = [];
  compare(chart.syncTrack, mid.syncTrack, "syncTrack", diffs);
  compare(chords(chart.tracks), chords(mid.tracks), "tracks", diffs);
  compare(chart.song.sections, mid.song.sections, "sections", diffs);
  // The last section runs to the song's end, which the vocals can push later.
  const last = `sections[${chart.song.sections.length - 1}].`;
  const unexpected = diffs.filter((diff) => !expectedDifference(diff) && !(diff[0].startsWith(last) && /Length$/.test(diff[0]) && diff[2] > diff[1]));
  const byPath = new Map();
  for (const diff of unexpected) {
    const key = diff[0].replace(/\[\d+\]/g, "[]");
    if (!byPath.has(key)) byPath.set(key, []);
    byPath.get(key).push(diff);
  }
  for (const [key, list] of byPath) {
    console.log(`  ${name}: ${list.length} x ${key}`);
    for (const [at, a, b] of list.slice(0, 3)) console.log(`      ${at}: chart ${JSON.stringify(a)} mid ${JSON.stringify(b)}`);
  }
  assert.equal(unexpected.length, 0, `${name}: the notes.mid loads like the notes.chart`);

  // The vocals part: the take's notes, at the ticks the take sings them on
  // the chart's beat map, with their words.
  const lead = expectedVocals.lines.find((line) => line.id === "lead") || expectedVocals.lines[0];
  // Each part, from the take itself: the lead (PART VOCALS, and HARM1 with
  // harmonies) and the harmony lines.
  const take = input.take || slottedTake(input.record);
  const chartOffset = Number(chartText.match(/^\s*Offset\s*=\s*(-?[\d.]+)/mi)?.[1]) || 0;
  const harmonies = ["harm2", "harm3"].map((id) => expectedVocals.lines.find((line) => line.id === id)).filter((line) => line && line !== lead);
  const sung = (line) => sungBy(take.vocals.lines.find((item) => item.id === line.id) || line, take, input.leadInMs, chartOffset);
  const loaded = vocalsOf(mid, delay);
  sameSung(name, "PART VOCALS", loaded, sung(lead));
  const parts = harmonies.length ? [lead, ...harmonies] : [];
  for (let i = 0; i < 3; i += 1) {
    sameSung(name, `HARM${i + 1}`, vocalsOf(mid, delay, "harmony", i), parts[i] ? sung(parts[i]) : []);
  }
  const midLyrics = lyricsOf(mid);
  const chartLyrics = lyricsOf(chart);
  // Marks alone (talky "#", slide "+") aren't words.
  const words = lead.notes.filter((note) => note[3].replace(/[#^*%$+\-=\s]/g, "")).length;
  assert.equal(midLyrics.length > 0, words > 0, `${name}: the notes.mid has a lyrics line when the take has words`);
  // A .chart event is quoted, so its words carry ' for ".
  const unquoted = (list) => list.map(([tick, text]) => [tick, text.replace(/"/g, "'")]);
  assert.deepEqual(unquoted(midLyrics), chartLyrics, `${name}: the lyrics line reads the same from both`);
  const timing = chartTiming(chartText);
  const firstMs = tickToMs(timing, lead.notes[0][0]);
  return { notes: loaded.length, words: midLyrics.length, firstMs };
}

// ---------- main ----------

// Which take the export writes: the slots the vocals tab shows, with the
// imported take in all of them until the song saves its own.
function checkSlotRules() {
  const vocals = syntheticVocals();
  const exports = (part) => exportNotesFile(syntheticChart(), { parts: { vocals: part } }, 0).name;
  const sung = { id: "take", vocals };
  assert.equal(exports({ slots: { expert: "take" }, takes: [sung] }), "notes.mid", "a slotted take is exported");
  assert.equal(exports({ slots: { expert: "" }, takes: [sung] }), "notes.chart", "cleared slots export no vocals");
  assert.equal(exports({ slots: { expert: "gone" }, takes: [sung] }), "notes.chart", "a slot whose take is gone is empty");
  assert.equal(exports({ takes: [sung], imported: vocals }), "notes.mid", "the imported vocals fill the slots until the song saves its own");
  assert.equal(exports({ takes: [sung], imported: vocals, removed: ["vocals_imported"] }), "notes.chart", "removed imported vocals aren't exported");
  assert.equal(exports({ slots: { expert: "" }, takes: [sung], imported: vocals }), "notes.chart", "cleared slots don't fall back to the imported vocals");
  assert.equal(exports({ slots: { hard: "vocals_imported" }, takes: [], imported: vocals }), "notes.mid", "a slot can point at the imported vocals");
  assert.equal(exports({ slots: { hard: "vocals_imported" }, takes: [], imported: vocals, removed: ["vocals_imported"] }), "notes.chart", "removed imported vocals stay out of a slot");
  console.log("vocals slot rules ok");
}

// A drums take moves onto the exported chart by where it sounds: its time
// plus its chart's Offset, less the exported chart's.
function checkPartOffsets() {
  const chart = (offset, tick) => ["[Song]", "{", `  Offset = ${offset}`, "  Resolution = 192", "}", "[SyncTrack]", "{", "  0 = B 120000", "}", "[ExpertDrums]", "{", `  ${tick} = N 0 0`, "}", ""].join("\n");
  const record = (text) => ({ parts: { drums: { slots: { expert: "d" }, takes: [{ id: "d", chart: { text }, settings: { difficulty: "expert" } }] } } });
  // 384 ticks is 1 s at 120 BPM, 192 a beat.
  assert.match(withPartTracks(chart(0, 0), record(chart(0.5, 384))).chartText, /\n\s*576 = N 0 0/, "a take's Offset is kept");
  assert.match(withPartTracks(chart(0.5, 0), record(chart(0, 384))).chartText, /\n\s*192 = N 0 0/, "the exported chart's Offset comes off");
  console.log("part offsets ok");
}

function main() {
  checkSlotRules();
  checkPartOffsets();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "autochart-midi-export-"));
  try {
    const vocalsCase = (vocals, options = {}, chart = {}) => ({ chartText: syntheticChart(chart), record: recordWith(vocals, options), leadInMs: options.leadInMs || 0 });
    const cases = [
      ["synthetic-192", { chartText: syntheticChart(), record: syntheticRecord(), leadInMs: 0 }],
      ["synthetic-480-offset", { chartText: syntheticChart({ resolution: 480, offset: 0.25 }), record: syntheticRecord(), leadInMs: 0 }],
      // The chart's Offset, the take's own offset and a lead-in the take
      // wasn't charted with, all at once.
      ["synthetic-offsets", { ...vocalsCase(syntheticVocals({ offset: 0.4 }), { leadInMs: 100 }, { offset: 0.25 }), leadInMs: 250 }],
      ["synthetic-negative-offset", vocalsCase(syntheticVocals({ offset: -0.3 }), {}, { offset: -0.2 })],
      ["synthetic-harmonies", vocalsCase(syntheticVocals({ lines: harmonyLines() }), {}, { offset: 0.1 })],
      ["synthetic-harmonies-no-lead", vocalsCase(syntheticVocals({ lines: harmonyLines({ lead: false }) }))],
      ["synthetic-wordless-talky", vocalsCase(syntheticVocals({ lines: wordlessTalkyLines() }))],
      ["synthetic-five-lane", { ...vocalsCase(syntheticVocals()), chartText: syntheticChart({ fiveLane: true }), proDrums: false }],
    ];
    for (const [index, file] of String(process.env.MIDI_EXPORT_SAMPLE || "").split(",").filter(Boolean).entries()) {
      const input = projectExport(file);
      const name = `sample-${index + 1}`;
      if (!input) {
        console.log(`${name}: no chart, skipped`);
        continue;
      }
      // Only a song whose slotted vocals are sung exports a notes.mid.
      if (!hasPitchedVocals(exportedVocals(input.record, input.chartText, input.leadInMs))) console.log(`${name}: no sung vocals in its slots, skipped`);
      else cases.push([name, input]);
    }
    const folders = cases.map(([name, input]) => ({ name, input, dirs: writeFolders(root, name, input) }));
    const out = path.join(root, "dump");
    execFileSync(process.execPath, [
      path.join(here, "yarg-engine", "runCs.cjs"), "--charts", "--vocals", "--instruments", INSTRUMENTS,
      ...folders.flatMap(({ dirs }) => [dirs.chart, dirs.mid]), out,
    ], { stdio: ["ignore", "inherit", "inherit"] });
    const index = JSON.parse(fs.readFileSync(path.join(out, "index.json"), "utf8"));
    const byDir = new Map(index.songs.map((song) => [path.resolve(song.songDir), JSON.parse(fs.readFileSync(path.join(out, song.file), "utf8"))]));
    for (const { name, input, dirs } of folders) {
      const dumps = { chart: byDir.get(path.resolve(dirs.chart)), mid: byDir.get(path.resolve(dirs.mid)) };
      assert.ok(dumps.chart && dumps.mid, `${name}: both folders were read`);
      const vocals = exportedVocals(input.record, input.chartText, input.leadInMs);
      const delay = Number(fs.readFileSync(path.join(dirs.mid, "song.ini"), "utf8").match(/^delay\s*=\s*(-?\d+)/m)?.[1] || 0) / 1000;
      const result = checkCase(name, dumps, input, vocals, delay);
      console.log(`${name}: same notes from both files; vocals ${result.notes} notes, ${result.words} words, first at ${(result.firstMs / 1000).toFixed(3)} s`);
    }
    console.log("MIDI export tests passed");
  } finally {
    if (!process.env.MIDI_EXPORT_KEEP) fs.rmSync(root, { recursive: true, force: true });
    else console.log(`kept ${root}`);
  }
}

// Run directly; scripts/test-midi-import.mjs borrows the synthetic song and the comparison.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
