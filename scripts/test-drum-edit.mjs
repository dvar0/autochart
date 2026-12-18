// Checks for src/lib/chart/drumEdit.js: a drum difficulty read into an editable
// doc and written back, the ops the drums Edit tab runs, and the time to
// rebuild a playable track.
//
//   node scripts/test-drum-edit.mjs
//   DRUM_EDIT_SAMPLE=/path/to/song.json node scripts/test-drum-edit.mjs
//     (also runs the drum takes of a saved project: parts.drums.takes[].chart.text)

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  readDrumDoc, writeDrumDoc, drumTrackFromDoc, addHit, removeHits, moveHits, setCymbal, setDouble, setDynamic,
  toggleRange, quantize, pasteHits, hitCount, noteCount, hitAt,
  hitsFromDrumLines, phrasesFromDrumLines, applyDrumRedo, pickDrumRedoTake,
  withDrumTouched, untouchDrumRegions, drumEditHistoryFromDoc, restoreDrumEditHistory,
} from "../src/lib/chart/drumEdit.js";
import { duplicateOffset } from "../src/pages/generate/edit/chartEditor.js";
import { parseChart } from "../src/lib/chart/parseChart.js";
import { convertFiveLaneToProDrums, isFiveLaneDrumChart } from "../shared/fiveLaneDrums.js";
import { importedPartTakes } from "../src/pages/generate/partTakes.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIFFICULTIES = ["expert", "hard", "medium", "easy"];

let checks = 0;
const eq = (actual, expected, label) => {
  checks += 1;
  assert.deepEqual(actual, expected, label);
};
const ok = (value, label) => {
  checks += 1;
  assert.ok(value, label);
};
const same = (a, b, label) => {
  checks += 1;
  assert.strictEqual(a, b, label);
};

// A small doc to run ops on: a chart text with the lines given, 192 a beat.
function chartWith(lines, name = "ExpertDrums") {
  return `[Song]\n{\n  Resolution = 192\n}\n[SyncTrack]\n{\n  0 = TS 4\n  0 = B 120000\n}\n[Events]\n{\n  0 = E "section Intro"\n  1536 = E "section Verse"\n}\n[${name}]\n{\n${lines.map((l) => `  ${l}`).join("\n")}\n}\n`;
}
const docOf = (lines) => readDrumDoc(chartWith(lines), "expert");
// A hit as "tick:lane", c for a cymbal, d for a 2x kick, g for a ghost note
// and a for an accent.
const summary = (doc) => doc.hits.map((h) => `${h.tick}:${h.lane}${h.cymbal ? "c" : ""}${h.double ? "d" : ""}${h.dynamic === "ghost" ? "g" : h.dynamic === "accent" ? "a" : ""}`);
const lanePhrase = ({ tick, length }, kind) => ({ tick, length, kind });

// What the real parser makes of a difficulty, as comparable plain data.
function parsedShape(text, difficulty) {
  const track = parseChart(text).drumTracks[difficulty];
  if (!track) return null;
  return {
    notes: track.notes.map((n) => ({ tick: n.tick, frets: n.frets, cymbals: n.cymbals, dynamics: n.dynamics, kick: n.kick, doubleKick: n.doubleKick })),
    starPower: track.starPower.map((s) => ({ tick: s.tick, length: s.length })),
    fills: track.fills.map((f) => ({ tick: f.tick, length: f.length })),
    rolls: track.rolls.filter((roll) => roll.kind === "roll").map((roll) => lanePhrase(roll, "roll")),
    swells: track.rolls.filter((roll) => roll.kind === "swell").map((roll) => lanePhrase(roll, "swell")),
    solos: track.solos,
  };
}
// What a doc says, in the same shape.
function docShape(doc) {
  const byTick = new Map();
  for (const hit of doc.hits) {
    const note = byTick.get(hit.tick) || { tick: hit.tick, frets: [], cymbals: [], dynamics: {}, kick: false, doubleKick: false };
    if (hit.lane === "kick") {
      note.kick = true;
      note.doubleKick = hit.double;
    } else {
      note.frets.push(hit.lane);
      if (hit.cymbal) note.cymbals.push(hit.lane);
      if (hit.dynamic) note.dynamics[hit.lane] = hit.dynamic;
    }
    byTick.set(hit.tick, note);
  }
  return {
    notes: [...byTick.values()].sort((a, b) => a.tick - b.tick),
    starPower: doc.starPower.map((s) => ({ tick: s.tick, length: s.length })),
    fills: doc.fills.map((f) => ({ tick: f.tick, length: f.length })),
    rolls: doc.rolls.map((roll) => lanePhrase(roll, "roll")),
    swells: doc.swells.map((roll) => lanePhrase(roll, "swell")),
    solos: doc.solos.map((s) => ({ startTick: s.tick, endTick: s.endTick })),
  };
}

// ---------- real charts: round trip ----------

const charts = [];
const addChart = (label, text) => charts.push({ label, text });

addChart("fixture: drums-basic", fs.readFileSync(path.join(root, "scripts/yarg-engine/fixtures/drums-basic/notes.chart"), "utf8"));
const sampleFile = process.env.DRUM_EDIT_SAMPLE || "";
if (fs.existsSync(sampleFile)) {
  const song = JSON.parse(fs.readFileSync(sampleFile, "utf8"));
  for (const take of song?.parts?.drums?.takes || []) {
    if (take?.chart?.text) addChart(`project take ${take.name} (${take.id.slice(0, 8)})`, take.chart.text);
  }
} else {
  console.log(`(no project sample at ${sampleFile}, skipping its takes)`);
}

// Inline: accents, ghosts, a 5-lane orange, rolls, text events, a stray flag,
// sustains, tabs for indentation, and the same with Windows line breaks.
const MESSY_BODY = [
  "0 = E \"mix 3 drums0d\"",
  "192 = N 0 0",
  "192 = N 1 0",
  "192 = N 34 0",
  "192 = E \"note on kick\"",
  "384 = N 2 0",
  "384 = N 66 0",
  "384 = N 41 0",
  "576 = N 4 0",
  "576 = N 5 0",
  "576 = N 68 0",
  "768 = S 65 96",
  "768 = N 3 0",
  "768 = N 67 0",
  "960 = N 5 0",
  "1152 = N 66 0",
  "1344 = N 1 48",
  "1344 = N 32 0",
  "1344 = N 0 0",
  "1536 = S 2 384",
  "1536 = E solo",
  "1536 = S 66 96",
  "1536 = N 2 0",
  "1728 = N 3 0",
  "1824 = E soloend",
  "1920 = S 64 192",
  "1920 = N 1 0",
  "1920 = N 2 0",
  "1920 = N 66 0",
  "1920 = N 3 0",
  "2112 = E \"lone event\"",
  "2304 = N 0 0",
];
const messyTab = chartWith(MESSY_BODY).replace(/\n  (\d+ =)/g, "\n\t$1");
addChart("inline: messy (accents, ghosts, orange, rolls)", chartWith(MESSY_BODY));
addChart("inline: messy, tab indent", messyTab);
addChart("inline: messy, CRLF", chartWith(MESSY_BODY).replace(/\n/g, "\r\n"));
addChart("inline: messy, no final newline", chartWith(MESSY_BODY).replace(/\n$/, ""));
addChart("inline: messy, BOM", `﻿${chartWith(MESSY_BODY)}`);
addChart("inline: unsorted body", chartWith(["384 = N 1 0", "192 = N 0 0", "192 = S 2 96", "", "960 = N 2 0"]));
addChart("inline: easy + expert", `${chartWith(["192 = N 1 0", "384 = N 0 0"], "EasyDrums")}[ExpertDrums]\n{\n  192 = N 2 0\n  384 = N 66 0\n}\n[ExpertSingle]\n{\n  192 = N 0 0\n}\n`);

let roundTrips = 0;
for (const { label, text } of charts) {
  let seen = 0;
  for (const difficulty of DIFFICULTIES) {
    const doc = readDrumDoc(text, difficulty);
    if (!doc) continue;
    seen += 1;
    roundTrips += 1;
    same(writeDrumDoc(text, difficulty, doc), text, `${label} ${difficulty}: write(read(x)) is x`);
    // The doc says what the parser says.
    eq(docShape(doc), (() => {
      const shape = parsedShape(text, difficulty);
      return { ...shape, solos: shape.solos.map((s) => ({ startTick: s.startTick, endTick: s.endTick })) };
    })(), `${label} ${difficulty}: doc matches parseChart`);
    // Hits come sorted, one a lane a tick, ids unique.
    const keys = doc.hits.map((h) => `${h.tick}:${h.lane}`);
    eq([...new Set(keys)].length, keys.length, `${label}: one hit a lane a tick`);
    eq(new Set(doc.hits.map((h) => h.id)).size, doc.hits.length, `${label}: ids are unique`);
    for (let i = 1; i < doc.hits.length; i++) ok(doc.hits[i - 1].tick <= doc.hits[i].tick, `${label}: sorted`);
    // Reading twice gives the same ids.
    eq(readDrumDoc(text, difficulty).hits.map((h) => h.id), doc.hits.map((h) => h.id), `${label}: stable ids`);
    ok(doc.endTick >= (doc.hits.at(-1)?.tick || 0), `${label}: endTick covers the hits`);
  }
  ok(seen > 0, `${label}: has drums`);
}
// A chart with no drums, and a missing difficulty.
eq(readDrumDoc(fs.readFileSync(path.join(root, "fixtures/chart-interoperability/clone-hero-standard.chart"), "utf8"), "expert"), null, "no drums reads null");
eq(readDrumDoc(charts[0].text, "medium"), null, "a missing difficulty reads null");
eq(readDrumDoc(chartWith(["0 = S 2 96", "0 = E solo"]), "expert"), null, "ranges with no hits read null");

// ---------- the messy chart in detail ----------

{
  const text = chartWith(MESSY_BODY);
  const doc = readDrumDoc(text, "expert");
  eq(doc.resolution, 192, "resolution");
  eq(doc.sections, [{ tick: 0, name: "Intro" }, { tick: 1536, name: "Verse" }], "sections");
  eq(summary(doc), [
    "192:kick", "192:0a", "384:1cg", "576:3c", "768:2c", "960:3", "1344:kickd", "1344:0", "1536:1", "1728:2",
    "1920:0", "1920:1c", "1920:2", "2304:kick",
  ], "hits");
  ok(doc.hits.find((h) => h.tick === 1344 && h.lane === "kick").double, "N 32 makes a 2x kick (even beside an N 0)");
  eq(doc.starPower, [{ id: doc.starPower[0].id, tick: 1536, length: 384 }], "star power");
  eq(doc.fills, [{ id: doc.fills[0].id, tick: 1920, length: 192 }], "fills");
  eq(doc.rolls, [{ id: doc.rolls[0].id, tick: 768, length: 96 }], "rolls");
  eq(doc.swells, [{ id: doc.swells[0].id, tick: 1536, length: 96 }], "swells");
  eq(doc.solos.map((s) => [s.tick, s.endTick]), [[1536, 1824]], "solos");
  ok(doc.endTick >= 2304, "endTick");
  ok(typeof doc.tempoMap.tickToSeconds === "function" && typeof doc.tempoMap.secondsToTick === "function", "tempo map");
  same(doc.tempoMap.tickToSeconds(384), 1, "tempo map: 384 ticks at 120 bpm is a second");

  // Remove the kick+red at 192: the accent stays with its red hit and the
  // kick's note event stays too while a hit is left at their tick; the stray
  // flag at 1152 stays.
  let next = removeHits(doc, [hitAt(doc, 192, "kick").id]);
  let out = writeDrumDoc(text, "expert", next);
  ok(out.includes("192 = N 1 0") && out.includes("192 = N 34 0") && out.includes("192 = E \"note on kick\""), "other lines stay while a hit is left at their tick");
  ok(!out.includes("192 = N 0 0"), "the removed hit's line is gone");
  next = removeHits(next, [hitAt(next, 192, 0).id]);
  out = writeDrumDoc(text, "expert", next);
  ok(!out.includes("192 = N 34") && !out.includes("note on kick"), "the accent and the other lines go when every hit at their tick is gone");
  ok(out.includes("0 = E \"mix 3 drums0d\"") && out.includes("2112 = E \"lone event\"") && out.includes("1152 = N 66 0"), "lines at ticks that never had a hit stay");
  ok(out.includes("768 = S 65 96") && out.includes("1536 = S 66 96"), "rolls stay with their hits");
  // The rest of the file is untouched.
  same(out.replace(/ {2}192 = [^\n]*\n/g, ""), text.replace(/ {2}192 = [^\n]*\n/g, ""), "only tick 192 changed");

  // Ghost notes and accents: a pad's own, written after its hit's lines.
  const red192 = () => hitAt(doc, 192, 0).id;
  const yellow384 = () => hitAt(doc, 384, 1).id;
  const ghost = writeDrumDoc(text, "expert", setDynamic(doc, [red192()], "ghost"));
  ok(ghost.includes("192 = N 1 0") && ghost.includes("192 = N 40 0") && !ghost.includes("192 = N 34"), "setting a ghost note rewrites the hit's lines");
  same(ghost.replace(/ {2}192 = [^\n]*\n/g, ""), text.replace(/ {2}192 = [^\n]*\n/g, ""), "…and only that tick");
  const normal = writeDrumDoc(text, "expert", setDynamic(doc, [yellow384()], "ghost", false));
  ok(normal.includes("384 = N 2 0") && normal.includes("384 = N 66 0") && !normal.includes("384 = N 41"), "making a hit normal drops its ghost note");
  const noGhost = setDynamic(doc, [yellow384()], "ghost", false);
  same(writeDrumDoc(text, "expert", setDynamic(noGhost, [hitAt(noGhost, 384, 1).id], "ghost")), text, "setting it back gives the original lines");
  ok(writeDrumDoc(text, "expert", setCymbal(doc, [yellow384()], false)).includes("384 = N 41 0"), "a hit rewritten for its cymbal keeps its ghost note");
  eq(parsedShape(ghost, "expert").notes.find((n) => n.tick === 192).dynamics, { 0: "ghost" }, "…parsed as a ghost");

  // An accent and a ghost note on one pad: the last one read wins, and both
  // lines stay while the hit isn't touched.
  const both = chartWith(["192 = N 1 0", "192 = N 40 0", "192 = N 34 0", "384 = N 2 0"]);
  const bothDoc = readDrumDoc(both, "expert");
  same(hitAt(bothDoc, 192, 0).dynamic, "accent", "the last of an accent and a ghost note wins");
  same(writeDrumDoc(both, "expert", bothDoc), both, "…and both lines round trip");
  const movedBoth = writeDrumDoc(both, "expert", moveHits(bothDoc, [hitAt(bothDoc, 192, 0).id], 96, 0));
  ok(movedBoth.includes("288 = N 1 0") && movedBoth.includes("288 = N 34 0") && !movedBoth.includes("N 40"), "…until the hit is rewritten: then one line says it");

  // A ghost note or an accent with no pad under it marks nothing: it stays,
  // until a hit is put in its place.
  const unhit = chartWith(["192 = N 42 0", "384 = N 0 0", "384 = N 37 0", "576 = N 2 0"]);
  const unhitDoc = readDrumDoc(unhit, "expert");
  eq(summary(unhitDoc), ["384:kick", "576:1"], "a dynamic with no pad there marks nothing");
  ok(writeDrumDoc(unhit, "expert", unhitDoc).includes("192 = N 42 0"), "it stays while nothing is put in its place");
  ok(writeDrumDoc(unhit, "expert", setCymbal(unhitDoc, [hitAt(unhitDoc, 576, 1).id], true)).includes("384 = N 37 0"), "…and through an edit elsewhere");
  const taken = writeDrumDoc(unhit, "expert", addHit(unhitDoc, 192, 2));
  ok(!taken.includes("192 = N 42 0") && taken.includes("192 = N 3 0"), "a hit put in its place goes without it");
  eq(parsedShape(taken, "expert").notes.find((n) => n.tick === 192).dynamics, {}, "…parsed as a normal hit");

  // The orange: kept while its hit is as it was, dropped once that changed.
  const green576 = hitAt(doc, 576, 3);
  ok(green576.cymbal, "a cymbal flag on a green that came with an orange");
  const same576 = writeDrumDoc(text, "expert", setCymbal(setCymbal(doc, [green576.id], false), [green576.id], true));
  same(same576, text, "undoing a change restores the original lines");
  const toTom = writeDrumDoc(text, "expert", setCymbal(doc, [green576.id], false));
  ok(!toTom.includes("576 = N 5 0") && !toTom.includes("576 = N 68") && toTom.includes("576 = N 4 0"), "changing a hit drops its orange and flag, writes the lane plainly");
  eq(parsedShape(toTom, "expert").notes.find((n) => n.tick === 576), { tick: 576, frets: [3], cymbals: [], dynamics: {}, kick: false, doubleKick: false }, "…and it parses as a green tom");
  ok(toTom.includes("768 = N 67 0") && toTom.includes("384 = N 41 0"), "other ticks untouched");
  // A lone orange moved away goes.
  const lone = hitAt(doc, 960, 3);
  const movedLone = writeDrumDoc(text, "expert", moveHits(doc, [lone.id], 96, 0));
  ok(!movedLone.includes("960 = N 5 0") && movedLone.includes("1056 = N 4 0"), "a moved orange becomes a plain green");

  // A stray flag (1152, yellow, no pad) stays, until a hit is put in its place.
  const stray = writeDrumDoc(text, "expert", addHit(doc, 1152, 1, { cymbal: false }));
  ok(!stray.includes("1152 = N 66 0") && stray.includes("1152 = N 2 0"), "a stray flag doesn't turn a new tom into a cymbal");
  eq(parsedShape(stray, "expert").notes.find((n) => n.tick === 1152).cymbals, [], "…parsed");
  const strayOther = writeDrumDoc(text, "expert", addHit(doc, 1152, 2, { cymbal: false }));
  ok(strayOther.includes("1152 = N 66 0"), "a hit in another lane leaves it");

  // Sustains and the like stay on hits that aren't touched.
  ok(writeDrumDoc(text, "expert", addHit(doc, 3000, 0)).includes("1344 = N 1 48"), "a sustain on an untouched hit stays");
  // Hand-written solo markers that pair with nothing stay while solos don't change.
  const strayMarkers = chartWith(["0 = E soloend", "192 = N 1 0", "384 = E solo", "576 = N 1 0"]);
  same(writeDrumDoc(strayMarkers, "expert", readDrumDoc(strayMarkers, "expert")), strayMarkers, "stray solo markers round trip");
}

// Other difficulties and tracks aren't touched.
{
  const text = charts.find((c) => c.label === "inline: easy + expert").text;
  const doc = readDrumDoc(text, "expert");
  const out = writeDrumDoc(text, "expert", addHit(doc, 960, 3));
  ok(out.includes("[EasyDrums]\n{\n  192 = N 1 0\n  384 = N 0 0\n}\n"), "the easy section is untouched");
  ok(out.endsWith("[ExpertSingle]\n{\n  192 = N 0 0\n}\n"), "the guitar section is untouched");
  const easy = writeDrumDoc(text, "easy", addHit(readDrumDoc(text, "easy"), 960, 0));
  ok(easy.includes("[ExpertDrums]\n{\n  192 = N 2 0\n  384 = N 66 0\n}\n"), "editing easy leaves expert as it was");
  // A difficulty the text lacks gets a section.
  const empty = { ...doc, hits: [], starPower: [], fills: [], rolls: [], swells: [], solos: [] };
  const grown = writeDrumDoc("[Song]\n{\n}\n", "hard", addHit(addHit(empty, 0, "kick"), 192, 1));
  eq(parsedShape(grown, "hard").notes.map((n) => [n.tick, n.kick, n.frets]), [[0, true, []], [192, false, [1]]], "a missing section is made");
  same(writeDrumDoc("[Song]\n{\n}\n", "hard", empty), "[Song]\n{\n}\n", "an empty doc makes no section");
  // The phrases of a doc written into a text without a drum section land there too.
  const withPhrases = { ...addHit(empty, 96, 1), fills: [{ id: "f1", tick: 96, length: 24 }], rolls: [{ id: "r1", tick: 192, length: 96 }], swells: [{ id: "w1", tick: 384, length: 48 }] };
  const moved = writeDrumDoc("[Song]\n{\n}\n", "hard", withPhrases);
  ok(moved.includes("[HardDrums]\n{\n  96 = N 2 0\n  96 = S 64 24\n  192 = S 65 96\n  384 = S 66 48\n}"), "rolls and swells are written as S 65 and S 66, by tick");
  eq(parsedShape(moved, "hard").rolls, [{ tick: 192, length: 96, kind: "roll" }], "…and parse back as a roll");
  eq(parsedShape(moved, "hard").swells, [{ tick: 384, length: 48, kind: "swell" }], "…and a swell");
  same(writeDrumDoc(moved, "hard", readDrumDoc(moved, "hard")), moved, "…and what was written round trips");
}

// ---------- ops ----------

{
  const base = () => docOf(["0 = N 0 0", "96 = N 1 0", "192 = N 2 0", "192 = N 66 0", "288 = N 3 0", "384 = N 4 0", "384 = N 68 0", "480 = N 32 0"]);
  const doc = base();
  eq(summary(doc), ["0:kick", "96:0", "192:1c", "288:2", "384:3c", "480:kickd"], "base doc");

  // hitCount, noteCount
  same(hitCount(doc), 6, "hitCount");
  same(noteCount(doc), 6, "noteCount, a hit a tick");
  same(noteCount(addHit(doc, 96, 2)), 6, "noteCount: a chord is one note");

  // addHit
  let next = addHit(doc, 576, 1, { cymbal: true });
  eq(summary(next).at(-1), "576:1c", "addHit adds");
  ok(next !== doc && doc.hits.length === 6, "ops don't change the doc they get");
  ok(next.endTick >= 576, "addHit grows endTick");
  ok(next.hits.every((h) => typeof h.id === "string"), "new hits have ids");
  eq(new Set(next.hits.map((h) => h.id)).size, 7, "new id is new");
  next = addHit(doc, 192, 1, { cymbal: false });
  eq(summary(next), ["0:kick", "96:0", "192:1", "288:2", "384:3c", "480:kickd"], "addHit over a hit replaces the flag");
  same(hitAt(next, 192, 1).id, hitAt(doc, 192, 1).id, "…and keeps its id");
  same(addHit(doc, 192, 1, { cymbal: true }), doc, "same flag: same doc");
  eq(hitAt(addHit(doc, 192, 1), 192, 1).cymbal, false, "no option means a tom");
  eq(summary(addHit(doc, 96, 0, { cymbal: true })), summary(doc), "cymbal ignored on red");
  same(addHit(doc, 96, 0, { cymbal: true }), doc, "…the same doc");
  eq(hitAt(addHit(doc, 600, "kick", { cymbal: true }), 600, "kick").cymbal, false, "cymbal ignored on the kick");
  same(addHit(doc, 0, "kick"), doc, "adding a kick where there is one: same doc");
  eq(summary(addHit(doc, 192, 2)), ["0:kick", "96:0", "192:1c", "192:2", "288:2", "384:3c", "480:kickd"], "chords sort by lane");
  eq(summary(addHit(doc, 0, 3)).slice(0, 2), ["0:kick", "0:3"], "kick sorts first at a tick");
  same(addHit(doc, 10, 7), doc, "a bad lane does nothing");
  eq(addHit(doc, -50, 0).hits[0].tick, 0, "a negative tick clamps to 0");
  eq(addHit(doc, 10.4, 0).hits[1].tick, 10, "ticks round");
  // two adds in a row get different ids
  const two = addHit(addHit(doc, 600, 0), 700, 0);
  eq(new Set(two.hits.map((h) => h.id)).size, 8, "ids stay unique across adds");

  // removeHits
  next = removeHits(doc, [hitAt(doc, 96, 0).id, "nope"]);
  eq(summary(next), ["0:kick", "192:1c", "288:2", "384:3c", "480:kickd"], "removeHits");
  same(removeHits(doc, []), doc, "remove nothing: same doc");
  same(removeHits(doc, ["nope"]), doc, "remove an unknown id: same doc");
  eq(removeHits(doc, doc.hits.map((h) => h.id)).hits, [], "remove all");
  eq(summary(removeHits(doc, new Set([hitAt(doc, 0, "kick").id]))).length, 5, "a Set of ids works");

  // moveHits
  const ids = (...pairs) => pairs.map(([t, l]) => hitAt(doc, t, l).id);
  next = moveHits(doc, ids([96, 0]), 96, 0);
  eq(summary(next), ["0:kick", "192:0", "192:1c", "288:2", "384:3c", "480:kickd"], "move in time");
  same(hitAt(next, 192, 0).id, hitAt(doc, 96, 0).id, "a moved hit keeps its id");
  next = moveHits(doc, ids([96, 0]), 0, 2);
  eq(summary(next), ["0:kick", "96:2", "192:1c", "288:2", "384:3c", "480:kickd"], "move across lanes");
  next = moveHits(doc, ids([288, 2]), 0, 5);
  eq(hitAt(next, 288, 3) ? "g" : "none", "g", "lanes clamp at green");
  next = moveHits(doc, ids([288, 2]), 0, -5);
  eq(hitAt(next, 288, 0) ? "r" : "none", "r", "lanes clamp at red");
  next = moveHits(doc, ids([96, 0], [192, 1]), -500, 0);
  eq(summary(next).slice(0, 3), ["0:kick", "0:0", "96:1c"], "ticks clamp at 0 as a group, keeping the shape");
  same(moveHits(doc, ids([0, "kick"], [96, 0]), -500, 0), doc, "a group already at 0 can't move earlier");
  next = moveHits(doc, ids([96, 0], [288, 2]), 0, 3);
  eq(summary(next).filter((s) => /^(96|288):/.test(s)), ["96:1", "288:3"], "lanes clamp as a group (green stops the move)");
  next = moveHits(doc, ids([0, "kick"]), 0, 2);
  same(next, doc, "a kick stays a kick: a lane move does nothing");
  next = moveHits(doc, ids([0, "kick"]), 96, 3);
  eq(summary(next).slice(0, 2), ["96:kick", "96:0"], "a kick moves in time only");
  same(moveHits(doc, ids([96, 0]), 0, 0), doc, "no move: same doc");
  same(moveHits(doc, ["nope"], 96, 0), doc, "unknown ids: same doc");
  // collisions replace
  next = moveHits(doc, ids([96, 0]), 0, 1);
  eq(summary(next), ["0:kick", "96:1", "192:1c", "288:2", "384:3c", "480:kickd"], "move to another lane");
  next = moveHits(doc, ids([96, 0]), 96, 1);
  eq(summary(next), ["0:kick", "192:1", "288:2", "384:3c", "480:kickd"], "a hit landing on another replaces it, taking the mover's flag");
  same(next.hits.length, 5, "…one fewer hit");
  same(hitAt(next, 192, 1).id, hitAt(doc, 96, 0).id, "…and the mover's id");
  // cymbal moved to red becomes a tom
  next = moveHits(doc, ids([192, 1]), 0, -1);
  eq(hitAt(next, 192, 0).cymbal, false, "a cymbal moved onto red is a tom");
  next = moveHits(doc, ids([192, 1]), 0, 1);
  eq(hitAt(next, 192, 2).cymbal, true, "a cymbal moved to blue stays a cymbal");
  // moving onto each other: two picked hits shifting together never collide
  next = moveHits(doc, ids([96, 0], [192, 1]), 0, 1);
  eq(summary(next).filter((s) => /^(96|192):/.test(s)), ["96:1", "192:2c"], "a group move keeps every hit");

  // setCymbal
  next = setCymbal(doc, ids([96, 0], [288, 2]), true);
  eq(summary(next), ["0:kick", "96:0", "192:1c", "288:2c", "384:3c", "480:kickd"], "cymbal on: red ignored, blue turns on");
  next = setCymbal(doc, ids([192, 1], [288, 2]), "toggle");
  eq(summary(next), ["0:kick", "96:0", "192:1c", "288:2c", "384:3c", "480:kickd"], "toggle with one off turns all on");
  next = setCymbal(doc, ids([192, 1], [384, 3]), "toggle");
  eq(summary(next), ["0:kick", "96:0", "192:1", "288:2", "384:3", "480:kickd"], "toggle with all on turns all off");
  same(setCymbal(doc, ids([96, 0], [0, "kick"]), true), doc, "no eligible hits: same doc");
  same(setCymbal(doc, ids([192, 1]), true), doc, "already on: same doc");
  same(setCymbal(doc, ids([288, 2]), false), doc, "already off: same doc");
  next = setCymbal(doc, ids([192, 1]), false);
  eq(summary(next)[2], "192:1", "cymbal off");

  // setDouble
  next = setDouble(doc, ids([0, "kick"]), true);
  eq(summary(next)[0], "0:kickd", "double on");
  next = setDouble(doc, ids([0, "kick"], [480, "kick"]), "toggle");
  eq(summary(next).filter((s) => s.includes("kick")), ["0:kickd", "480:kickd"], "toggle with one off turns all on");
  next = setDouble(next, ids([0, "kick"], [480, "kick"]), "toggle");
  eq(summary(next).filter((s) => s.includes("kick")), ["0:kick", "480:kick"], "toggle with all on turns all off");
  same(setDouble(doc, ids([96, 0]), true), doc, "double only on kicks: pads do nothing");
  same(setDouble(doc, ids([480, "kick"]), true), doc, "already double: same doc");
  eq(summary(setDouble(doc, ids([96, 0], [0, "kick"]), true))[0], "0:kickd", "pads in the pick are ignored");
  ok(setDouble(doc, ids([0, "kick"]), true).hits.every((h) => h.lane === "kick" || !h.double), "no pad becomes double");

  // setDynamic
  next = setDynamic(doc, ids([96, 0], [192, 1]), "ghost");
  eq(summary(next), ["0:kick", "96:0g", "192:1cg", "288:2", "384:3c", "480:kickd"], "ghost notes on");
  same(hitAt(next, 192, 1).cymbal, true, "…a ghost keeps its cymbal");
  next = setDynamic(doc, ids([96, 0], [288, 2]), "accent");
  eq(summary(next), ["0:kick", "96:0a", "192:1c", "288:2a", "384:3c", "480:kickd"], "accents on");
  next = setDynamic(doc, ids([96, 0], [192, 1], [0, "kick"]), "ghost", "toggle");
  eq(summary(next), ["0:kick", "96:0g", "192:1cg", "288:2", "384:3c", "480:kickd"], "toggle with none set turns them all on; the kick is left alone");
  next = setDynamic(setDynamic(doc, ids([96, 0]), "ghost"), ids([96, 0]), "ghost", "toggle");
  eq(summary(next), summary(doc), "toggle with all of them ghosts makes them normal");
  let mixed = setDynamic(setDynamic(doc, ids([96, 0], [288, 2]), "ghost"), ids([288, 2]), "accent");
  eq(summary(mixed).filter((s) => /^(96|288):/.test(s)), ["96:0g", "288:2a"], "an accent replaces a ghost note");
  eq(summary(setDynamic(mixed, ids([96, 0], [288, 2]), "ghost", "toggle")).filter((s) => /^(96|288):/.test(s)), ["96:0g", "288:2g"], "toggle with one not a ghost makes them all ghosts");
  eq(summary(setDynamic(mixed, ids([96, 0], [288, 2]), "accent", false)).filter((s) => /^(96|288):/.test(s)), ["96:0", "288:2"], "off makes them all normal, a ghost note too");
  same(setDynamic(doc, ids([0, "kick"], [480, "kick"]), "accent"), doc, "kicks only: nothing to do");
  same(setDynamic(doc, ids([96, 0]), "ghost", false), doc, "already normal: same doc");
  eq(setDynamic(doc, ids([288, 2]), "accent", "toggle"), setDynamic(doc, ids([288, 2]), "accent"), "toggle and on agree when none is set");
  same(setDynamic(doc, ids([96, 0]), "loud"), doc, "an unknown dynamic does nothing");
  ok(setDynamic(doc, doc.hits.map((h) => h.id), "accent").hits.every((h) => h.lane === "kick" ? !h.dynamic : h.dynamic === "accent"), "every pad, no kick");
  // A ghost moves and snaps with its hit.
  next = moveHits(setDynamic(doc, ids([96, 0]), "ghost"), ids([96, 0]), 0, 1);
  eq(summary(next).filter((s) => /^96:/.test(s)), ["96:1g"], "a moved hit keeps its ghost note");
  eq(hitAt(quantize(docOf(["100 = N 1 0", "100 = N 40 0"]), ["h0"], 96), 96, 0).dynamic, "ghost", "quantize keeps it too");
  // A moved hit landing on another brings its own dynamic.
  next = moveHits(setDynamic(doc, ids([96, 0]), "accent"), ids([96, 0]), 96, 1);
  same(hitAt(next, 192, 1).dynamic, "accent", "the mover's dynamic wins the place");

  // quantize
  const messy = docOf(["100 = N 1 0", "190 = N 2 0", "290 = N 3 0", "400 = N 4 0", "430 = N 0 0", "432 = N 2 0"]);
  next = quantize(messy, messy.hits.map((h) => h.id), 96);
  eq(summary(next), ["96:0", "192:1", "288:2", "384:kick", "384:3", "480:1"], "quantize to a step");
  next = quantize(messy, [hitAt(messy, 100, 0).id], 48);
  eq(summary(next)[0], "96:0", "only the picked ones");
  same(quantize(messy, [hitAt(messy, 100, 0).id], 100), messy, "already on the grid: same doc");
  same(quantize(messy, [], 96), messy, "nothing picked: same doc");
  same(quantize(messy, messy.hits.map((h) => h.id), 0), messy, "no step: same doc");
  const half = docOf(["144 = N 1 0"]);
  eq(quantize(half, half.hits.map((h) => h.id), 96).hits[0].tick, 192, "halves round up");
  const clash = docOf(["90 = N 1 0", "100 = N 1 0", "192 = N 2 0"]);
  next = quantize(clash, clash.hits.map((h) => h.id), 96);
  eq(summary(next), ["96:0", "192:1"], "two hits snapping to one place: the closer stays");
  same(hitAt(next, 96, 0).id, hitAt(clash, 100, 0).id, "…the one that moved less (100 is 4 from 96, 90 is 6)");
  const unpicked = docOf(["96 = N 1 0", "100 = N 1 0"]);
  next = quantize(unpicked, [hitAt(unpicked, 100, 0).id], 96);
  eq(summary(next), ["96:0"], "a snapped hit replaces an unpicked one");
  same(hitAt(next, 96, 0).id, hitAt(unpicked, 100, 0).id, "…and keeps its own id");
  eq(hitAt(quantize(docOf(["100 = N 2 0", "100 = N 66 0"]), ["h0"], 96), 96, 1).cymbal, true, "quantize keeps cymbals");

  // pasteHits
  const pasteBase = docOf(["0 = N 1 0", "96 = N 2 0", "96 = N 66 0"]);
  const pasted = pasteHits(pasteBase, [
    { tick: 96, lane: 1, cymbal: false },
    { tick: 192, lane: 0, cymbal: true, dynamic: "accent" },
    { tick: 192, lane: "kick", double: true, dynamic: "ghost" },
  ]);
  eq(summary(pasted.doc), ["0:0", "96:1", "192:kickd", "192:0a"], "pasted hits go in");
  same(hitAt(pasted.doc, 96, 1).cymbal, false, "…a copy replaces the hit at its place");
  same(hitAt(pasted.doc, 192, 0).cymbal, false, "…red is never a cymbal");
  same(hitAt(pasted.doc, 192, 0).dynamic, "accent", "…pads keep their mark");
  same(hitAt(pasted.doc, 192, "kick").double, true, "…a kick keeps 2x");
  same(hitAt(pasted.doc, 192, "kick").dynamic, null, "…and has no mark");
  same(pasted.ids.length, 3, "…their ids come back");
  same(new Set(pasted.doc.hits.map((h) => h.id)).size, 4, "…ids stay unique");
  same(pasteHits(pasteBase, []).doc, pasteBase, "nothing to paste changes nothing");

  // duplicate: the picked hits pasted a span plus a grid step on
  const dupBase = docOf(["0 = N 2 0", "96 = N 66 0", "96 = N 5 0", "192 = N 0 0"]);
  const dupSpan = 192;
  const dupAt = duplicateOffset(dupSpan, 48, 192);
  same(dupAt, 192 + 48, "a drum selection goes a span plus a grid step on");
  const dup = pasteHits(dupBase, dupBase.hits.map((h) => ({ ...h, tick: h.tick + dupAt })));
  eq(summary(dup.doc), [...summary(dupBase), ...summary(dupBase).map((line) => { const [tick, rest] = line.split(":"); return `${Number(tick) + dupAt}:${rest}`; })].sort((x, y) => Number.parseInt(x) - Number.parseInt(y) || (x < y ? -1 : 1)), "the copies keep cymbals and kicks");
  same(pasteHits(dupBase, dupBase.hits.map((h) => ({ ...h, tick: h.tick + 96 }))).doc.hits.filter((h) => h.tick === 192).length, 2, "a copy on a hit replaces it, as paste does");

  // ranges
  const rdoc = docOf(["0 = N 0 0", "96 = S 2 192", "480 = S 2 96", "672 = S 2 96", "768 = E solo", "960 = E soloend", "1152 = S 64 96", "1920 = N 1 0"]);
  eq(rdoc.starPower.map((s) => [s.tick, s.length]), [[96, 192], [480, 96], [672, 96]], "ranges start");
  const sp = (d) => d.starPower.map((s) => [s.tick, s.length]);
  // add
  let r = toggleRange(rdoc, "starPower", 1000, 1100);
  eq(sp(r), [[96, 192], [480, 96], [672, 96], [1000, 100]], "add a range");
  r = toggleRange(rdoc, "starPower", 100, 400);
  eq(sp(r), [[96, 304], [480, 96], [672, 96]], "adding over a range extends it");
  r = toggleRange(rdoc, "starPower", 288, 480);
  eq(sp(r), [[96, 480], [672, 96]], "adding that touches two joins them");
  r = toggleRange(rdoc, "starPower", 0, 2000);
  eq(sp(r), [[0, 2000]], "a span over everything makes one range");
  same(r.starPower[0].id, rdoc.starPower[0].id, "the joined range keeps the first id");
  r = toggleRange(rdoc, "starPower", 576, 672);
  eq(sp(r), [[96, 192], [480, 288]], "touching ranges merge");
  // remove
  r = toggleRange(rdoc, "starPower", 96, 288);
  eq(sp(r), [[480, 96], [672, 96]], "a span equal to a range removes it");
  r = toggleRange(rdoc, "starPower", 144, 192);
  eq(sp(r), [[96, 48], [192, 96], [480, 96], [672, 96]], "a span inside a range splits it");
  ok(new Set(r.starPower.map((s) => s.id)).size === r.starPower.length, "…with new ids");
  r = toggleRange(rdoc, "starPower", 96, 144);
  eq(sp(r), [[144, 144], [480, 96], [672, 96]], "a span at the start trims it");
  r = toggleRange(rdoc, "starPower", 240, 288);
  eq(sp(r), [[96, 144], [480, 96], [672, 96]], "a span at the end trims it");
  let joined = toggleRange(rdoc, "starPower", 576, 672);
  r = toggleRange(joined, "starPower", 500, 700);
  eq(sp(r), [[96, 192], [480, 20], [700, 68]], "covered across touching ranges: removed from the union");
  r = toggleRange(rdoc, "starPower", 100, 500);
  eq(sp(r), [[96, 480], [672, 96]], "a span that isn't covered, even partly, adds");
  same(toggleRange(rdoc, "starPower", 300, 300), rdoc, "an empty span: same doc");
  eq(sp(toggleRange(rdoc, "starPower", 288, 96)), sp(toggleRange(rdoc, "starPower", 96, 288)), "start and end can come either way round");
  same(toggleRange(rdoc, "other", 0, 96), rdoc, "an unknown kind: same doc");
  ok(r !== rdoc && rdoc.starPower.length === 3, "the doc it got is unchanged");
  // fills + solos
  eq(toggleRange(rdoc, "fills", 1152, 1248).fills, [], "fills toggle off");
  eq(toggleRange(rdoc, "fills", 1344, 1440).fills.map((f) => [f.tick, f.length]), [[1152, 96], [1344, 96]], "fills toggle on");
  eq(toggleRange(rdoc, "solos", 768, 960).solos, [], "solos toggle off");
  eq(toggleRange(rdoc, "solos", 800, 900).solos.map((s) => [s.tick, s.endTick]), [[768, 800], [900, 960]], "a solo splits");
  eq(toggleRange(rdoc, "solos", 960, 1100).solos.map((s) => [s.tick, s.endTick]), [[768, 1100]], "solos join");
  eq(toggleRange(rdoc, "solos", 1500, 1700).solos.map((s) => [s.tick, s.endTick]), [[768, 960], [1500, 1700]], "solos add");
  ok(toggleRange(rdoc, "solos", 1500, 5000).endTick >= 5000, "a range past the end grows endTick");
  // rolls + swells: their own kinds, apart from each other and from fills
  const lanesOf = (d, kind) => d[kind].map((r) => [r.tick, r.length]);
  const laned = docOf(["0 = N 0 0", "96 = S 65 192", "480 = S 66 96", "1920 = N 1 0"]);
  eq(lanesOf(laned, "rolls"), [[96, 192]], "a roll reads into rolls");
  eq(lanesOf(laned, "swells"), [[480, 96]], "a swell reads into swells");
  eq(lanesOf(laned, "fills"), [], "…not fills");
  r = toggleRange(laned, "rolls", 1000, 1100);
  eq(lanesOf(r, "rolls"), [[96, 192], [1000, 100]], "add a roll");
  eq(lanesOf(r, "swells"), [[480, 96]], "…leaving the swells");
  r = toggleRange(laned, "rolls", 96, 288);
  eq(lanesOf(r, "rolls"), [], "a span equal to a roll removes it");
  r = toggleRange(laned, "rolls", 0, 2000);
  eq(lanesOf(r, "rolls"), [[0, 2000]], "a span over everything makes one roll");
  eq(lanesOf(toggleRange(laned, "swells", 0, 2000), "swells"), [[0, 2000]], "swells range like rolls");
  r = toggleRange(laned, "swells", 100, 480);
  eq(lanesOf(r, "swells"), [[100, 476]], "adding that touches a swell extends it");
  eq(lanesOf(r, "rolls"), [[96, 192]], "…and leaves the rolls");
  ok(toggleRange(laned, "rolls", 1500, 5000).endTick >= 5000, "a roll past the end grows endTick");

  // Ids never repeat across kinds or adds.
  let busy = rdoc;
  for (let k = 0; k < 6; k++) busy = toggleRange(toggleRange(addHit(busy, 5000 + k * 96, 1), "solos", 6000 + k * 200, 6100 + k * 200), k % 2 ? "rolls" : "swells", 7000 + k * 200, 7100 + k * 200);
  const all = [...busy.hits, ...busy.starPower, ...busy.fills, ...busy.rolls, ...busy.swells, ...busy.solos].map((x) => x.id);
  eq(new Set(all).size, all.length, "ids are unique across hits and ranges");
}

// ---------- write -> parse gives what the doc says ----------

{
  const text = chartWith(MESSY_BODY);
  let doc = readDrumDoc(text, "expert");
  const pick = (t, l) => hitAt(doc, t, l)?.id;
  const steps = [
    () => { doc = addHit(doc, 2400, 2, { cymbal: true }); },
    () => { doc = addHit(doc, 2400, "kick"); },
    () => { doc = setDouble(doc, [hitAt(doc, 2400, "kick").id], true); },
    () => { doc = moveHits(doc, [pick(384, 1), pick(768, 2)], 192, 1); },
    () => { doc = removeHits(doc, [pick(1728, 2)]); },
    () => { doc = setCymbal(doc, [pick(960, 3), pick(1920, 2)], true); },
    () => { doc = toggleRange(doc, "starPower", 2000, 2300); },
    () => { doc = toggleRange(doc, "starPower", 1600, 1700); },
    () => { doc = toggleRange(doc, "fills", 2304, 2400); },
    () => { doc = toggleRange(doc, "solos", 2000, 2200); },
    () => { doc = setDynamic(doc, [pick(960, 3), pick(1920, 0), pick(2304, "kick")], "accent"); },
    () => { doc = setDynamic(doc, [pick(1920, 0)], "ghost"); },
    () => { doc = toggleRange(doc, "rolls", 2200, 2300); },
    () => { doc = toggleRange(doc, "swells", 1000, 1100); },
    () => { doc = toggleRange(doc, "rolls", 1000, 1100); },
    () => { doc = toggleRange(doc, "swells", 1536, 1632); },
    () => { doc = quantize(doc, doc.hits.map((h) => h.id), 48); },
    () => { doc = moveHits(doc, [pick(1344, "kick")], -1344, 0); },
  ];
  let out = text;
  steps.forEach((step, index) => {
    step();
    out = writeDrumDoc(text, "expert", doc);
    eq(docShape(readDrumDoc(out, "expert")), docShape(doc), `step ${index + 1}: parse gives what the doc says`);
    // Writing from the new text gives the same text.
    same(writeDrumDoc(out, "expert", readDrumDoc(out, "expert")), out, `step ${index + 1}: the written text round trips`);
    eq(parsedShape(out, "expert").notes.length, noteCount(doc), `step ${index + 1}: noteCount is the parser's note count`);
  });
  // Outside the drum section nothing changed.
  const cut = (s) => s.slice(0, s.indexOf("[ExpertDrums]"));
  same(cut(out), cut(text), "text before the section is untouched");
  // A chart written by hand with Windows line breaks keeps them.
  const crlf = chartWith(MESSY_BODY).replace(/\n/g, "\r\n");
  const crlfOut = writeDrumDoc(crlf, "expert", addHit(readDrumDoc(crlf, "expert"), 2500, 1));
  ok(!/[^\r]\n/.test(crlfOut), "CRLF stays CRLF, new lines included");
  ok(crlfOut.includes("\r\n  2500 = N 2 0\r\n"), "new lines use the file's indent");
  const tabs = writeDrumDoc(messyTab, "expert", addHit(readDrumDoc(messyTab, "expert"), 2500, 1));
  ok(tabs.includes("\n\t2500 = N 2 0\n"), "new lines use the file's tab indent");
  // A doc read from one text written into another (a chart with the same track).
  const other = chartWith(["192 = N 2 0"]);
  const mixed = writeDrumDoc(other, "expert", readDrumDoc(text, "expert"));
  eq(docShape(readDrumDoc(mixed, "expert")), docShape(readDrumDoc(text, "expert")), "a doc written into another text reads back the same");
}

// New lines land in tick order next to the lines that stayed.
{
  const text = chartWith(["0 = N 0 0", "192 = N 1 0", "192 = N 34 0", "384 = N 2 0", "576 = E \"keep\""]);
  const out = writeDrumDoc(text, "expert", addHit(addHit(readDrumDoc(text, "expert"), 192, 2), 100, 3));
  eq(out.slice(out.indexOf("[ExpertDrums]")).match(/ {2}\d+ = .*/g).map((s) => s.trim()), ["0 = N 0 0", "100 = N 4 0", "192 = N 1 0", "192 = N 3 0", "192 = N 34 0", "384 = N 2 0", "576 = E \"keep\""], "new lines sit by tick, hits before the lines that aren't");
}

// ---------- drumTrackFromDoc ----------

{
  const text = chartWith(MESSY_BODY);
  const doc = moveHits(readDrumDoc(text, "expert"), ["h2"], 96, 0);
  const track = drumTrackFromDoc(text, "expert", doc);
  same(track.instrument, "drums", "a drums track");
  same(track.difficulty, "expert", "its difficulty");
  same(track.notes.length, noteCount(doc), "its notes");
  same(track.chartText, writeDrumDoc(text, "expert", doc), "play mode gets the written text");
  ok(track.notes.every((n) => typeof n.time === "number"), "notes have times");
  // The track carries what the highway shows: each pad's dynamic, and each
  // roll and swell in seconds over the lanes its hits are on (a tick is half
  // a second over 384 here, so they are read in half-seconds).
  const byTick = new Map(track.notes.map((n) => [n.tick, n]));
  eq(byTick.get(192).dynamics, { 0: "accent" }, "an accent reaches the track");
  eq(byTick.get(480).dynamics, { 1: "ghost" }, "…and a ghost note, moved with its hit");
  eq(byTick.get(576).dynamics, {}, "a normal hit has none");
  const ticks = (seconds) => Math.round(seconds * 384);
  eq(track.rolls.map((roll) => [roll.kind, ticks(roll.start), ticks(roll.end), ...roll.lanes]), [
    ["roll", 768, 864, 2, 2], ["swell", 1536, 1632, 1, 1],
  ], "rolls and swells in seconds over their lanes");
  eq(track.fills.map((fill) => [ticks(fill.start), ticks(fill.end)]), [[1920, 2112]], "fills in seconds");
  // A roll with hits on lanes apart spans them, its last tick held; one with
  // no hit has no lanes.
  const spread = drumTrackFromDoc(text, "expert", toggleRange(doc, "rolls", 192, 480));
  eq(spread.rolls.map((roll) => roll.lanes), [[0, 1], [2, 2], [1, 1]], "a roll over the red and the yellow spans both (rolls come by tick)");
  eq(drumTrackFromDoc(text, "expert", toggleRange(doc, "rolls", 3000, 3200)).rolls.at(-1).lanes, null, "a roll with no hit has no lanes");
  const empty = drumTrackFromDoc(text, "expert", removeHits(doc, doc.hits.map((h) => h.id)));
  same(empty.notes.length, 0, "an emptied doc is a track with no notes");
}

// How long a rebuild takes on a long Expert chart (a 12-minute song, tempo
// changes, a guitar part beside the drums as an imported chart has).
{
  const lines = [];
  const guitar = [];
  const sync = ["  0 = TS 4", "  0 = B 128000"];
  let tick = 0;
  let hits = 0;
  for (let beat = 0; beat < 1500; beat++) {
    if (beat % 16 === 0) sync.push(`  ${beat * 192} = B ${(126 + (beat % 7)) * 1000}`);
    for (let k = 0; k < 4; k++) {
      tick = beat * 192 + k * 48;
      if (k % 2 === 0) { lines.push(`  ${tick} = N 2 0`, `  ${tick} = N 66 0`); hits += 1; }
      if (k === 0 || (beat % 2 && k === 2)) { lines.push(`  ${tick} = N 0 0`); hits += 1; }
      if (k === 1 || k === 3) { lines.push(`  ${tick} = N 1 0`); hits += 1; }
      guitar.push(`  ${tick} = N ${k} 0`);
    }
    if (beat % 40 === 0) lines.push(`  ${beat * 192} = S 2 768`);
  }
  const long = `[Song]\n{\n  Resolution = 192\n}\n[SyncTrack]\n{\n${sync.join("\n")}\n}\n[Events]\n{\n  0 = E "section Intro"\n}\n[ExpertSingle]\n{\n${guitar.join("\n")}\n}\n[ExpertDrums]\n{\n${lines.join("\n")}\n}\n`;
  const doc = readDrumDoc(long, "expert");
  ok(doc.hits.length > 5000, `a long chart (${doc.hits.length} hits)`);
  same(writeDrumDoc(long, "expert", doc), long, "long chart round trip");
  const edited = moveHits(doc, [doc.hits[100].id], 48, 0);
  const time = (fn, runs = 15) => {
    fn();
    const samples = [];
    for (let i = 0; i < runs; i++) {
      const start = performance.now();
      fn();
      samples.push(performance.now() - start);
    }
    samples.sort((a, b) => a - b);
    return samples[Math.floor(samples.length / 2)];
  };
  const rebuild = time(() => drumTrackFromDoc(long, "expert", edited));
  const write = time(() => writeDrumDoc(long, "expert", edited));
  const read = time(() => readDrumDoc(long, "expert"));
  const op = time(() => moveHits(doc, [doc.hits[100].id, doc.hits[101].id], 48, 1));
  console.log(`long chart: ${doc.hits.length} hits, ${(long.length / 1024).toFixed(0)} KB (with a guitar part)`);
  console.log(`  drumTrackFromDoc ${rebuild.toFixed(1)} ms (write ${write.toFixed(1)}, read ${read.toFixed(1)}, one op ${op.toFixed(2)})`);
  // Shared CI machines run several times slower than a desktop.
  const budget = process.env.CI ? 120 : 30;
  ok(rebuild < budget, `drumTrackFromDoc under ${budget} ms (${rebuild.toFixed(1)})`);
}

// ---------- star power the games can read ----------

{
  // A chart whose star power overlaps, repeats and has bad lengths: an edit
  // writes it back as whole, ordered phrases with none over another.
  const bad = chartWith(["0 = N 1 0", "192 = N 2 0", "384 = N 3 0", "384 = S 2 48", "0 = S 2 200", "100 = S 2 200", "100 = S 2 200", "500 = S 2 0", "510 = S 2 abc", "600 = S 2 12.6"]);
  const starLines = (text) => text.split("\n").filter((line) => /= S 2 /.test(line)).map((line) => line.trim());
  const edited = writeDrumDoc(bad, "expert", addHit(readDrumDoc(bad, "expert"), 576, 0));
  eq(starLines(edited), ["0 = S 2 300", "384 = S 2 48", "600 = S 2 13"], "an edit writes star power whole, in order and not over another");
  eq(starLines(writeDrumDoc(edited, "expert", readDrumDoc(edited, "expert"))), starLines(edited), "and writing it again changes nothing");
  const spans = toggleRange(toggleRange(docOf(["0 = N 1 0"]), "starPower", 10.4, 99.6), "starPower", NaN, Infinity);
  ok(spans.starPower.every((range) => Number.isInteger(range.tick) && Number.isInteger(range.length) && range.length > 0), "a range toggled over odd ticks is whole");
}

// ---------- inpaint note/phrase lines ----------

{
  // Engine drum note lines: 0 kick, 32 2x kick, 1-4 pads (5 folds to green),
  // 66-68 cymbal flags, 34-37 accents, 40-43 ghost notes.
  const lines = [
    [0, 0, 0],
    [192, 1, 0], [192, 34, 0],
    [384, 2, 0], [384, 66, 0],
    [576, 32, 0],
    [768, 5, 0], [768, 68, 0],
    [960, 3, 0], [960, 42, 0],
    [1152, 67, 0], // a flag with no pad under it: dropped
    [1344, 4, 0], [1344, 37, 0], [1344, 43, 0], // accent then ghost: the last wins
  ];
  const hits = hitsFromDrumLines(lines);
  eq(hits.map((h) => [h.tick, h.lane, h.cymbal, h.double, h.dynamic]), [
    [0, "kick", false, false, null],
    [192, 0, false, false, "accent"],
    [384, 1, true, false, null],
    [576, "kick", false, true, null],
    [768, 3, true, false, null],
    [960, 2, false, false, "ghost"],
    [1344, 3, false, false, "ghost"],
  ], "hitsFromDrumLines parses hits, flags and dynamics");
  ok(hits.every((h) => typeof h.id === "string" && h.id), "…every hit has an id");
  eq(new Set(hits.map((h) => h.id)).size, hits.length, "…ids unique");
  eq(hitsFromDrumLines([]), [], "no lines, no hits");
  eq(hitsFromDrumLines(null), [], "null lines, no hits");
  eq(hitsFromDrumLines([[100, 9, 0], [100, 200, 0], ["x", "y", 0]]), [], "unknown values and junk are dropped");
  // Same shape readDrumDoc makes, so the two agree.
  const doc = docOf(["0 = N 0 0", "192 = N 1 0", "192 = N 34 0", "384 = N 2 0", "384 = N 66 0"]);
  eq(hitsFromDrumLines([[0, 0, 0], [192, 1, 0], [192, 34, 0], [384, 2, 0], [384, 66, 0]]).map((h) => [h.tick, h.lane, h.cymbal, h.dynamic]),
    doc.hits.map((h) => [h.tick, h.lane, h.cymbal, h.dynamic]), "…same as readDrumDoc for the same lines");

  // Phrase lines: 65 a roll, 66 a swell.
  const phrases = phrasesFromDrumLines([[768, 65, 96], [1536, 66, 48], [2000, 65, 0], [2304, 99, 10], [2400, 65, 12.6]]);
  eq(phrases.rolls.map((r) => [r.tick, r.length]), [[768, 96], [2000, 0], [2400, 13]], "rolls parsed, lengths rounded");
  eq(phrases.swells.map((r) => [r.tick, r.length]), [[1536, 48]], "swells parsed");
  ok(phrases.rolls.every((r) => typeof r.id === "string"), "…with ids");
  eq(phrasesFromDrumLines([]), { rolls: [], swells: [] }, "no phrases");
  eq(phrasesFromDrumLines(null), { rolls: [], swells: [] }, "null phrases");
}

// ---------- applyDrumRedo / pickDrumRedoTake ----------

{
  // 4/4 at 192: a bar is 768 ticks. Region [768, 1536) is bar 2.
  const text = chartWith([
    "0 = N 0 0", "192 = N 1 0",
    "768 = N 0 0", "960 = N 2 0", "960 = N 66 0", "1152 = S 65 96",
    "1536 = N 3 0", "1536 = S 2 384", "1728 = S 64 192", "1920 = E solo", "2112 = E soloend", "2304 = N 4 0",
  ]);
  const base = readDrumDoc(text, "expert");
  eq(summary(base), ["0:kick", "192:0", "768:kick", "960:1c", "1536:2", "2304:3"], "redo base doc");

  const try0 = { hits: hitsFromDrumLines([[768, 1, 0], [960, 1, 0], [1056, 32, 0]]), rolls: [{ id: "x", tick: 800, length: 64 }], swells: [] };
  const try1 = { hits: hitsFromDrumLines([[768, 4, 0], [768, 68, 0], [1200, 3, 0], [1200, 42, 0]]), rolls: [], swells: [{ id: "y", tick: 900, length: 48 }] };
  const areas = [{
    region: { startTick: 768, endTick: 1536 },
    label: "Bar 2",
    tries: [try0, try1],
    seams: [0.1, 0.2],
    pick: 1,
  }];
  const done = applyDrumRedo(base, areas);
  ok(done !== base, "applyDrumRedo makes a new doc");
  eq(done.redos.length, 1, "one redo record");
  const redo = done.redos[0];
  eq([redo.region.startTick, redo.region.endTick], [768, 1536], "the record's region");
  same(redo.label, "Bar 2", "its label");
  eq(redo.original.hits.map((h) => [h.tick, h.lane]), [[768, "kick"], [960, 1]], "the original keeps the region's hits");
  eq(redo.original.rolls.map((r) => [r.tick, r.length]), [[1152, 96]], "…and its rolls");
  eq(redo.takes.length, 2, "both tries stored");
  eq(redo.takes[0].hits.map((h) => [h.tick, h.lane]), [[768, 0], [960, 0], [1056, "kick"]], "a try is the region's bars swapped in");
  eq(redo.takes[1].hits.map((h) => [h.tick, h.lane, h.cymbal, h.dynamic]), [[768, 3, true, null], [1200, 2, false, "ghost"]], "the chosen try's hits");
  eq(redo.takes[1].swells.map((r) => [r.tick, r.length]), [[900, 48]], "…and its swells");
  eq(redo.takes[0].rolls.map((r) => [r.tick, r.length]), [[800, 64]], "the other try's rolls stay reachable");
  same(redo.active, 1, "the chosen try is active");
  same(redo.picked, 1, "…and picked");
  eq(redo.seams, [0.1, 0.2], "seams stored");
  eq(done.runs.length, 1, "one run");
  same(redo.runId, done.runs[0].id, "the record names its run");
  eq(redo.takeRuns, [done.runs[0].id, done.runs[0].id], "each try names the run");
  eq(redo.runPicks[done.runs[0].id], { index: 1, matchedWith: null }, "the run's pick");
  // The doc shows the chosen try in the region, everything else untouched.
  eq(summary(done), ["0:kick", "192:0", "768:3c", "1200:2g", "1536:2", "2304:3"], "hits in the region are the chosen try's");
  eq(done.rolls.map((r) => [r.tick, r.length]), [], "the region's old roll is replaced");
  eq(done.swells.map((r) => [r.tick, r.length]), [[900, 48]], "…by the try's swell");
  eq(done.starPower.map((s) => [s.tick, s.length]), [[1536, 384]], "star power kept");
  eq(done.fills.map((f) => [f.tick, f.length]), [[1728, 192]], "fills kept");
  eq(done.solos.map((s) => [s.tick, s.endTick]), [[1920, 2112]], "solos kept");
  ok(new Set(done.hits.map((h) => h.id)).size === done.hits.length, "hit ids stay unique after renumbering");
  // The written text round trips and keeps the untouched lines byte for byte.
  const out = writeDrumDoc(text, "expert", done);
  eq(docShape(readDrumDoc(out, "expert")), docShape(done), "write -> read gives the doc");
  ok(out.includes("1536 = S 2 384") && out.includes("1728 = S 64 192") && out.includes("1920 = E solo"), "star power, fill and solo lines stay");
  ok(!out.includes("960 = N 2 0"), "the replaced hit's line is gone");
  ok(out.includes("768 = N 4 0") && out.includes("768 = N 68 0"), "the try's green cymbal is written");
  same(writeDrumDoc(out, "expert", readDrumDoc(out, "expert")), out, "the written text round trips");

  // Empty areas change nothing.
  same(applyDrumRedo(base, []), base, "no areas: same doc");
  same(applyDrumRedo(base, null), base, "null areas: same doc");

  // Switching versions: Original (-1), Try 0, Try 1.
  const as0 = pickDrumRedoTake(done, redo.id, 0);
  eq(summary(as0), ["0:kick", "192:0", "768:0", "960:0", "1056:kickd", "1536:2", "2304:3"], "try 0 swapped in");
  eq(as0.rolls.map((r) => [r.tick, r.length]), [[800, 64]], "…with its roll");
  eq(as0.swells, [], "…and no swell");
  same(as0.redos[0].active, 0, "the record's active follows");
  const original = pickDrumRedoTake(as0, redo.id, -1);
  eq(summary(original), summary(base), "back to the original");
  eq(original.rolls.map((r) => [r.tick, r.length]), [[1152, 96]], "…with its roll");
  same(original.redos[0].active, -1, "active -1 is the original");
  const again = pickDrumRedoTake(done, redo.id, 1);
  same(again, done, "picking the active version changes nothing");
  same(pickDrumRedoTake(done, "nope", 0), done, "an unknown record changes nothing");
  same(pickDrumRedoTake(done, redo.id, 99), done, "an unknown try changes nothing");
  eq(docShape(readDrumDoc(writeDrumDoc(text, "expert", original), "expert")), docShape(base), "the original writes back as the base");
  eq(done.starPower, base.starPower, "star power untouched through picks");

  // Inpainting the same bars again adds tries to the record; the original
  // and earlier tries stay reachable.
  const more = applyDrumRedo(done, [{
    region: { startTick: 768, endTick: 1536 },
    label: "Bar 2",
    tries: [{ hits: hitsFromDrumLines([[768, 2, 0]]), rolls: [], swells: [] }],
    seams: [0.3],
    pick: 0,
  }]);
  eq(more.redos.length, 1, "still one record");
  eq(more.redos[0].takes.length, 3, "the new try is added");
  eq(more.redos[0].original.hits.map((h) => [h.tick, h.lane]), [[768, "kick"], [960, 1]], "the original is kept");
  eq(summary(more), ["0:kick", "192:0", "768:1", "1536:2", "2304:3"], "the new try shows");
  eq(pickDrumRedoTake(more, more.redos[0].id, 1).hits.filter((h) => h.tick >= 768 && h.tick < 1536).map((h) => h.tick), [768, 1200], "the earlier try is still reachable");
  eq(more.runs.length, 2, "a second run");

  // A record over an older record's bars replaces it, keeping its original.
  const wider = applyDrumRedo(base, [{
    region: { startTick: 0, endTick: 1536 },
    label: "Bars 1–2",
    tries: [{ hits: hitsFromDrumLines([[0, 0, 0], [768, 1, 0]]), rolls: [], swells: [] }],
    seams: [],
    pick: 0,
  }]);
  eq(wider.redos.length, 1, "one record over both bars");
  eq(wider.redos[0].original.hits.map((h) => [h.tick, h.lane]), [[0, "kick"], [192, 0], [768, "kick"], [960, 1]], "its original spans both bars");
  eq(summary(wider), ["0:kick", "768:0", "1536:2", "2304:3"], "the region swapped");

  // Hand-edited ticks in the region are cleared by the regenerate.
  const touched = withDrumTouched(base, addHit(base, 900, 1));
  eq(touched.touched, [900], "a hand edit marks its tick");
  const redone = applyDrumRedo(touched, areas);
  eq(redone.touched, [], "the regenerate clears the region's touched ticks");
  const outside = applyDrumRedo(withDrumTouched(base, addHit(base, 2000, 1)), areas);
  eq(outside.touched, [2000], "…but not ticks outside it");
  eq(untouchDrumRegions({ touched: [100, 900] }, [{ startTick: 768, endTick: 1536 }]).touched, [100], "untouchDrumRegions");
  same(untouchDrumRegions(base, []), base, "nothing to untouch: same doc");
}

// ---------- touched ticks on manual edits ----------

{
  const base = docOf(["0 = N 0 0", "192 = N 1 0", "384 = N 2 0"]);
  eq(withDrumTouched(base, addHit(base, 500, 1)).touched, [500], "addHit touches its tick");
  eq(withDrumTouched(base, removeHits(base, [hitAt(base, 192, 0).id])).touched, [192], "removeHits touches the tick");
  eq(withDrumTouched(base, moveHits(base, [hitAt(base, 192, 0).id], 96, 0)).touched, [192, 288], "moveHits touches both ends");
  eq(withDrumTouched(base, setCymbal(base, [hitAt(base, 384, 1).id], true)).touched, [384], "setCymbal touches");
  eq(withDrumTouched(base, setDynamic(base, [hitAt(base, 192, 0).id], "ghost")).touched, [192], "setDynamic touches");
  eq(withDrumTouched(base, toggleRange(base, "rolls", 100, 200)).touched, [100], "a roll painted by hand touches its start");
  eq(withDrumTouched(base, toggleRange(base, "starPower", 100, 200)).touched, [], "star power is not a hit edit");
  same(withDrumTouched(base, base), base, "no change: same doc");
  const once = withDrumTouched(base, addHit(base, 500, 1));
  const twice = withDrumTouched(once, addHit(once, 500, 1));
  eq(twice.touched, [500], "adding a hit where one is (no change) adds no new tick");
}

// ---------- edit history on the take ----------

{
  const text = chartWith(["0 = N 0 0", "768 = N 1 0", "960 = N 2 0", "1152 = S 65 96", "1536 = N 3 0", "1536 = S 2 384"]);
  const base = readDrumDoc(text, "expert");
  same(drumEditHistoryFromDoc(base), null, "no redos and no touched: null history");

  const areas = [{
    region: { startTick: 768, endTick: 1536 },
    label: "Bar 2",
    tries: [
      { hits: hitsFromDrumLines([[768, 1, 0], [960, 2, 0], [960, 66, 0], [1000, 32, 0]]), rolls: [{ id: "x", tick: 800, length: 64 }], swells: [] },
      { hits: hitsFromDrumLines([[768, 4, 0], [900, 2, 0], [900, 41, 0]]), rolls: [], swells: [{ id: "y", tick: 1000, length: 32 }] },
    ],
    seams: [0.5],
    pick: 0,
  }];
  const done = applyDrumRedo(withDrumTouched(base, addHit(base, 2000, 1)), areas);
  const history = drumEditHistoryFromDoc(done);
  ok(history, "a doc with redos has a history");
  eq(history.runs, done.runs, "runs kept");
  eq(history.touched, [2000], "touched kept");
  // Plain JSON: survives a stringify round trip unchanged.
  eq(JSON.parse(JSON.stringify(history)), JSON.parse(JSON.stringify(history)), "history is plain JSON");
  eq(history.redos.length, 1, "one redo in the history");
  const hRedo = history.redos[0];
  eq([hRedo.region.startTick, hRedo.region.endTick], [768, 1536], "region kept");
  same(hRedo.label, "Bar 2", "label kept");
  same(hRedo.active, 0, "active kept");
  eq(hRedo.original.hits.map((h) => [h.tick, h.lane]), [[768, 0], [960, 1]], "original encoded without ids");
  ok(hRedo.original.hits.every((h) => h.id === undefined), "…ids dropped");
  eq(hRedo.takes.length, 2, "both tries");
  eq(hRedo.takes[0].rolls, [{ tick: 800, length: 64 }], "rolls encoded");
  eq(hRedo.takes[1].swells, [{ tick: 1000, length: 32 }], "swells encoded");

  // Restore onto a freshly read doc.
  const fresh = readDrumDoc(text, "expert");
  const restored = restoreDrumEditHistory(fresh, history);
  eq(restored.redos.length, 1, "the redo comes back");
  const rRedo = restored.redos[0];
  eq([rRedo.region.startTick, rRedo.region.endTick], [768, 1536], "region");
  same(rRedo.label, "Bar 2", "label");
  same(rRedo.active, 0, "active");
  eq(rRedo.original.hits.map((h) => [h.tick, h.lane, h.cymbal, h.double, h.dynamic]), [[768, 0, false, false, null], [960, 1, false, false, null]], "original hits decoded");
  eq(rRedo.takes[0].hits.map((h) => [h.tick, h.lane, h.cymbal, h.double]), [[768, 0, false, false], [960, 1, true, false], [1000, "kick", false, true]], "try 0 hits (the 66 flag rides its pad, the 32 is a 2x kick)");
  eq(rRedo.takes[1].hits.map((h) => [h.tick, h.lane, h.dynamic]), [[768, 3, null], [900, 1, "ghost"]], "try 1 hits (the 41 is a ghost on yellow)");
  eq(rRedo.takes[0].rolls.map((r) => [r.tick, r.length]), [[800, 64]], "rolls back");
  eq(rRedo.takes[1].swells.map((r) => [r.tick, r.length]), [[1000, 32]], "swells back");
  eq(restored.runs, history.runs, "runs back");
  eq(restored.touched, [2000], "touched back");
  ok(restored.redos.every((r) => [...r.original.hits, ...r.takes.flatMap((t) => t.hits), ...r.takes.flatMap((t) => t.rolls), ...r.takes.flatMap((t) => t.swells)].every((item) => typeof item.id === "string")), "restored pieces get ids");
  const allIds = [...restored.hits, ...restored.redos.flatMap((r) => [...r.original.hits, ...r.takes.flatMap((t) => [...t.hits, ...t.rolls, ...t.swells])])].map((h) => h.id);
  eq(new Set(allIds).size, allIds.length, "restored ids never collide with the doc's own");
  ok(restored.nextId > base.nextId, "nextId moved past the restored ids");
  // The restored doc's picks still work and write the same chart.
  const picked = pickDrumRedoTake(restored, rRedo.id, 1);
  eq(picked.hits.filter((h) => h.tick >= 768 && h.tick < 1536).map((h) => [h.tick, h.lane, h.dynamic]), [[768, 3, null], [900, 1, "ghost"]], "picking a restored try swaps its hits");
  const out = writeDrumDoc(text, "expert", picked);
  eq(docShape(readDrumDoc(out, "expert")), docShape(picked), "a restored doc writes and reads back");
  // The guitar editor's history readers work on the drum doc's shape too.
  same(restoreDrumEditHistory(fresh, null), fresh, "null history: same doc");
  same(restoreDrumEditHistory(fresh, {}), fresh, "a history without redos: same doc");
  const early = restoreDrumEditHistory(fresh, { redos: [{ ...hRedo, takeRuns: ["run_gone"] }], runs: [], touched: [] });
  eq(early.redos[0].takeRuns, ["run_early", "run_early"], "tries whose run is gone count as one early press");
  eq(early.runs, [{ id: "run_early", at: 0 }], "…added to the runs");
  // A redo whose active/picked don't fit is clamped.
  const clamped = restoreDrumEditHistory(fresh, { redos: [{ ...hRedo, active: 99, picked: 99 }], runs: history.runs, touched: [] });
  same(clamped.redos[0].active, -1, "an out-of-range active becomes the original");
  same(clamped.redos[0].picked, 0, "…an out-of-range picked becomes 0");
}

// ---------- five-lane drums -> four-lane Pro ----------

{
  const fiveLaneChart = chartWith([
    "0 = N 0 0",
    "192 = N 1 0",
    "192 = N 34 0",
    "384 = N 2 0",
    "384 = N 35 0",
    "576 = N 3 0",
    "576 = N 36 0",
    "768 = N 4 0",
    "768 = N 37 0",
    "960 = N 5 0",
    "960 = N 38 0",
    "1152 = N 1 0",
    "1152 = N 40 0",
    "1344 = N 4 0",
    "1344 = N 43 0",
    "1536 = N 5 0",
    "1536 = N 44 0",
    "1728 = N 32 0",
  ], "ExpertDrums");
  ok(isFiveLaneDrumChart(fiveLaneChart), "five-lane chart detected from N 5");
  ok(!isFiveLaneDrumChart(chartWith(["0 = N 2 0", "0 = N 66 0"])), "cymbal flags mean four-lane Pro");
  ok(isFiveLaneDrumChart("[ExpertDrums]\n{\n  0 = N 1 0\n}\n", { fiveLaneDrums: true }), "explicit metadata forces five-lane");
  ok(!isFiveLaneDrumChart(fiveLaneChart, { fiveLaneDrums: false }), "explicit false forces four-lane");

  const converted = convertFiveLaneToProDrums(fiveLaneChart);
  const cdoc = readDrumDoc(converted, "expert");
  eq(summary(cdoc), [
    "0:kick", "192:0a", "384:1ca", "576:2a", "768:3ca", "960:3a",
    "1152:0g", "1344:3cg", "1536:3g", "1728:kickd",
  ], "five-lane pads/dynamics map to 4-lane Pro (yellow/green cymbals, blue/green toms)");
  ok(converted.includes("384 = N 2 0") && converted.includes("384 = N 66 0"), "yellow cymbal keeps its flag");
  ok(converted.includes("576 = N 3 0") && !converted.includes("576 = N 67 0"), "blue tom has no flag");
  ok(converted.includes("768 = N 4 0") && converted.includes("768 = N 68 0"), "orange cymbal becomes green cymbal");
  ok(converted.includes("960 = N 4 0") && converted.split("960 = N 68 0").length === 1, "green floor tom becomes green tom");
  ok(converted.includes("1536 = N 43 0"), "green floor tom ghost maps to green");
  ok(converted.includes("1344 = N 43 0"), "orange cymbal ghost maps to green");
  ok(converted.includes("1344 = N 4 0") && converted.includes("1344 = N 68 0"), "orange cymbal at a ghost tick keeps its flag");

  // N 4 + N 5 at one tick -> Blue Cymbal + Green Tom.
  const collision45 = chartWith(["0 = N 2 0", "0 = N 4 0", "0 = N 5 0"], "ExpertDrums");
  const c45 = readDrumDoc(collision45, "expert");
  eq(summary(c45), ["0:1c", "0:2c", "0:3"], "N 4 + N 5 resolves to Blue Cymbal + Green Tom");
  eq(parseChart(convertFiveLaneToProDrums(collision45)).drumTracks.expert.notes[0].cymbals, [1, 2], "collision 4+5: yellow and blue cymbals");

  // N 3 + N 4 + N 5 -> Yellow Tom + Blue Cymbal + Green Tom.
  const collision345 = chartWith(["0 = N 3 0", "0 = N 4 0", "0 = N 5 0"], "ExpertDrums");
  const c345 = readDrumDoc(collision345, "expert");
  eq(summary(c345), ["0:1", "0:2c", "0:3"], "N 3 + N 4 + N 5 resolves to Yellow Tom + Blue Cymbal + Green Tom");

  // All four pads: N 4 folds into N 5 (Green Tom), warning-free deterministic output.
  const collision2345 = chartWith(["0 = N 2 0", "0 = N 3 0", "0 = N 4 0", "0 = N 5 0"], "ExpertDrums");
  const c2345 = readDrumDoc(collision2345, "expert");
  eq(summary(c2345), ["0:1c", "0:2", "0:3"], "all four pads fold N 4 into Green Tom");

  // Cross-difficulty: Expert N 4 + N 5 makes Hard's lone N 4 Blue Cymbal too.
  const cross = `[Song]\n{\n  Resolution = 192\n}\n[SyncTrack]\n{\n  0 = TS 4\n  0 = B 120000\n}\n[Events]\n{\n}\n[HardDrums]\n{\n  0 = N 4 0\n}\n[ExpertDrums]\n{\n  0 = N 4 0\n  0 = N 5 0\n}\n`;
  const crossOut = convertFiveLaneToProDrums(cross);
  const crossChart = parseChart(crossOut);
  eq(crossChart.drumTracks.hard.notes[0].cymbals, [2], "Hard N 4 becomes Blue Cymbal when Expert has N 4 + N 5");
  eq(crossChart.drumTracks.expert.notes[0].cymbals, [2], "Expert shares the Blue Cymbal");
  eq(summary(readDrumDoc(crossOut, "hard")), ["0:2c"], "Hard doc is consistent with Expert");

  // Preview parser converts five-lane on its own.
  const preview = parseChart(fiveLaneChart);
  same(preview.drumTracks.expert.notes.length > 0, true, "preview parser converts five-lane drums");
  eq(preview.drumTracks.expert.notes.find((n) => n.tick === 384).cymbals, [1], "preview yellow is a cymbal");
  eq(preview.drumTracks.expert.notes.find((n) => n.tick === 768).cymbals, [3], "preview orange is a green cymbal");
  // Writing a 5-lane take converts the full chart in its 4-lane Pro edit.
  const edited = writeDrumDoc(fiveLaneChart, "expert", cdoc);
  ok(!/=\s*N\s+5\b/.test(edited), "writing the converted doc removes N 5");
  eq(summary(readDrumDoc(edited, "expert")), summary(cdoc), "converted edit reads back");

  // Mixed five-lane and already-four-lane sections: collision lanes come only
  // from five-lane sections, and four-lane sections/flags stay untouched.
  const mixedHeader = `[Song]\n{\n  Resolution = 192\n}\n[SyncTrack]\n{\n  0 = TS 4\n  0 = B 120000\n}\n[Events]\n{\n}\n`;
  const mixedFiveAndFour = `${mixedHeader}[HardDrums]\n{\n  0 = N 4 0\n  0 = N 5 0\n}\n[ExpertDrums]\n{\n  0 = N 2 0\n  0 = N 66 0\n  0 = N 3 0\n  0 = N 4 0\n  0 = N 68 0\n}\n`;
  const mixedOut = convertFiveLaneToProDrums(mixedFiveAndFour);
  ok(mixedOut.includes("[ExpertDrums]\n{\n  0 = N 2 0\n  0 = N 66 0\n  0 = N 3 0\n  0 = N 4 0\n  0 = N 68 0\n}"), "already-4-lane Expert section and cymbal flags stay untouched");
  eq(summary(readDrumDoc(mixedOut, "hard")), ["0:2c", "0:3"], "5-lane Hard N 4 + N 5 resolves from five-lane lanes only");
  eq(summary(readDrumDoc(mixedOut, "expert")), ["0:1c", "0:2", "0:3c"], "4-lane Expert pads and flags stay as written");
  const lowerOnlyN4 = `${mixedHeader}[HardDrums]\n{\n  0 = N 4 0\n}\n[ExpertDrums]\n{\n  0 = N 2 0\n  0 = N 3 0\n  0 = N 4 0\n  0 = N 5 0\n}\n`;
  const lowerOut = convertFiveLaneToProDrums(lowerOnlyN4);
  eq(summary(readDrumDoc(lowerOut, "hard")), ["0:3c"], "Hard N 4 without its own N 5 folds to green cymbal when Expert has all pads");
  eq(summary(readDrumDoc(lowerOut, "expert")), ["0:1c", "0:2", "0:3"], "Expert all-four still folds N 4 into N 5");
  ok(!isFiveLaneDrumChart("[ExpertDrums]\n{\n  0 = N 2 0\n  0 = N 66 0\n}", { fiveLaneDrums: true }), "four-lane flags win over five-lane metadata");

  // A 5-lane chart with no N 5 notes uses five_lane_drums metadata.
  const noFiveChart = chartWith(["0 = N 2 0", "0 = N 4 0", "192 = N 1 0"]);
  ok(!isFiveLaneDrumChart(noFiveChart), "no N 5 and no flags isn't five-lane without metadata");
  ok(isFiveLaneDrumChart(noFiveChart, { fiveLaneDrums: true }), "metadata marks a no-N 5 chart five-lane");
  const noFiveDoc = readDrumDoc(noFiveChart, "expert", { fiveLaneDrums: true });
  eq(summary(noFiveDoc), ["0:1c", "0:3c", "192:0"], "metadata five-lane read maps its cymbals");
  const noFiveWritten = writeDrumDoc(noFiveChart, "expert", noFiveDoc, { fiveLaneDrums: true });
  ok(noFiveWritten.includes("0 = N 66 0") && noFiveWritten.includes("0 = N 68 0"), "metadata five-lane write emits Pro cymbal flags");
  ok(!isFiveLaneDrumChart(noFiveWritten, { fiveLaneDrums: true }), "written four-lane flags win over five-lane metadata");
  const noFiveTrack = drumTrackFromDoc(noFiveChart, "expert", noFiveDoc, { fiveLaneDrums: true });
  ok(noFiveTrack.notes.some((note) => note.cymbals?.includes(1)) && noFiveTrack.notes.some((note) => note.cymbals?.includes(3)), "metadata five-lane doc builds a playable Pro track");
  const noFiveParsed = parseChart(noFiveChart, { fiveLaneDrums: true });
  same(noFiveParsed.fiveLaneDrums, true, "parseChart receives five-lane metadata");
  ok(noFiveParsed.drumTracks.expert.notes.some((note) => note.cymbals?.includes(1)), "preview parser converts no-N 5 five-lane cymbals");
  const noFivePreview = importedPartTakes(noFiveChart, "drums", 6, undefined, { fiveLaneDrums: true })[0];
  ok(noFivePreview?.track?.notes?.some((note) => note.cymbals?.includes(1)), "imported drums preview take receives five-lane metadata");
  same(noFivePreview?.meta?.fiveLaneDrums, true, "imported drums take keeps five-lane metadata");
}

console.log(`${checks} checks, ${roundTrips} round trips over ${charts.length} charts`);
console.log("drum edit: passed");
