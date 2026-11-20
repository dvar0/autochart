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
  readDrumDoc, writeDrumDoc, drumTrackFromDoc, addHit, removeHits, moveHits, setCymbal, setDouble,
  toggleRange, quantize, defaultCymbal, hitCount, noteCount, hitAt,
} from "../src/lib/chart/drumEdit.js";
import { parseChart } from "../src/lib/chart/parseChart.js";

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
const summary = (doc) => doc.hits.map((h) => `${h.tick}:${h.lane}${h.cymbal ? "c" : ""}${h.double ? "d" : ""}`);

// What the real parser makes of a difficulty, as comparable plain data.
function parsedShape(text, difficulty) {
  const track = parseChart(text).drumTracks[difficulty];
  if (!track) return null;
  return {
    notes: track.notes.map((n) => ({ tick: n.tick, frets: n.frets, cymbals: n.cymbals, kick: n.kick, doubleKick: n.doubleKick })),
    starPower: track.starPower.map((s) => ({ tick: s.tick, length: s.length })),
    fills: track.fills.map((f) => ({ tick: f.tick, length: f.length })),
    solos: track.solos,
  };
}
// What a doc says, in the same shape.
function docShape(doc) {
  const byTick = new Map();
  for (const hit of doc.hits) {
    const note = byTick.get(hit.tick) || { tick: hit.tick, frets: [], cymbals: [], kick: false, doubleKick: false };
    if (hit.lane === "kick") {
      note.kick = true;
      note.doubleKick = hit.double;
    } else {
      note.frets.push(hit.lane);
      if (hit.cymbal) note.cymbals.push(hit.lane);
    }
    byTick.set(hit.tick, note);
  }
  return {
    notes: [...byTick.values()].sort((a, b) => a.tick - b.tick),
    starPower: doc.starPower.map((s) => ({ tick: s.tick, length: s.length })),
    fills: doc.fills.map((f) => ({ tick: f.tick, length: f.length })),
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
    "192:kick", "192:0", "384:1c", "576:3c", "768:2c", "960:3", "1344:kickd", "1344:0", "1536:1", "1728:2",
    "1920:0", "1920:1c", "1920:2", "2304:kick",
  ], "hits");
  ok(doc.hits.find((h) => h.tick === 1344 && h.lane === "kick").double, "N 32 makes a 2x kick (even beside an N 0)");
  eq(doc.starPower, [{ id: doc.starPower[0].id, tick: 1536, length: 384 }], "star power");
  eq(doc.fills, [{ id: doc.fills[0].id, tick: 1920, length: 192 }], "fills");
  eq(doc.solos.map((s) => [s.tick, s.endTick]), [[1536, 1824]], "solos");
  ok(doc.endTick >= 2304, "endTick");
  ok(typeof doc.tempoMap.tickToSeconds === "function" && typeof doc.tempoMap.secondsToTick === "function", "tempo map");
  same(doc.tempoMap.tickToSeconds(384), 1, "tempo map: 384 ticks at 120 bpm is a second");

  // Remove the kick+red at 192: the accent and the kick's note event go with
  // their tick only when no hit is left there; the stray flag at 1152 stays.
  let next = removeHits(doc, [hitAt(doc, 192, "kick").id]);
  let out = writeDrumDoc(text, "expert", next);
  ok(out.includes("192 = N 1 0") && out.includes("192 = N 34 0") && out.includes("192 = E \"note on kick\""), "other lines stay while a hit is left at their tick");
  ok(!out.includes("192 = N 0 0"), "the removed hit's line is gone");
  next = removeHits(next, [hitAt(next, 192, 0).id]);
  out = writeDrumDoc(text, "expert", next);
  ok(!out.includes("192 = N 34") && !out.includes("note on kick"), "other lines go when every hit at their tick is gone");
  ok(out.includes("0 = E \"mix 3 drums0d\"") && out.includes("2112 = E \"lone event\"") && out.includes("1152 = N 66 0"), "lines at ticks that never had a hit stay");
  ok(out.includes("768 = S 65 96") && out.includes("1536 = S 66 96"), "rolls stay with their hits");
  // The rest of the file is untouched.
  same(out.replace(/ {2}192 = [^\n]*\n/g, ""), text.replace(/ {2}192 = [^\n]*\n/g, ""), "only tick 192 changed");

  // The orange: kept while its hit is as it was, dropped once that changed.
  const green576 = hitAt(doc, 576, 3);
  ok(green576.cymbal, "a cymbal flag on a green that came with an orange");
  const same576 = writeDrumDoc(text, "expert", setCymbal(setCymbal(doc, [green576.id], false), [green576.id], true));
  same(same576, text, "undoing a change restores the original lines");
  const toTom = writeDrumDoc(text, "expert", setCymbal(doc, [green576.id], false));
  ok(!toTom.includes("576 = N 5 0") && !toTom.includes("576 = N 68") && toTom.includes("576 = N 4 0"), "changing a hit drops its orange and flag, writes the lane plainly");
  eq(parsedShape(toTom, "expert").notes.find((n) => n.tick === 576), { tick: 576, frets: [3], cymbals: [], kick: false, doubleKick: false }, "…and it parses as a green tom");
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
  const grown = writeDrumDoc("[Song]\n{\n}\n", "hard", addHit(addHit({ ...doc, hits: [], starPower: [], fills: [], solos: [] }, 0, "kick"), 192, 1));
  eq(parsedShape(grown, "hard").notes.map((n) => [n.tick, n.kick, n.frets]), [[0, true, []], [192, false, [1]]], "a missing section is made");
  same(writeDrumDoc("[Song]\n{\n}\n", "hard", { ...doc, hits: [], starPower: [], fills: [], solos: [] }), "[Song]\n{\n}\n", "an empty doc makes no section");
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

  // defaultCymbal
  const hat = docOf(["0 = N 2 0", "0 = N 66 0", "96 = N 2 0", "96 = N 66 0", "192 = N 3 0", "288 = N 2 0"]);
  same(defaultCymbal(hat, 1, 100), true, "continues a cymbal pattern");
  same(defaultCymbal(hat, 1, 96), true, "the nearest earlier hit, not one at the same tick");
  same(defaultCymbal(hat, 1, 400), false, "the nearest earlier hit is a tom");
  same(defaultCymbal(hat, 1, 50), true, "between hits");
  same(defaultCymbal(hat, 1, 0), false, "nothing earlier");
  same(defaultCymbal(hat, 2, 400), false, "a lane with a tom");
  same(defaultCymbal(hat, 3, 400), false, "a lane with nothing");
  same(defaultCymbal(hat, 0, 400), false, "red is never a cymbal");
  same(defaultCymbal(hat, "kick", 400), false, "the kick neither");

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

  // Ids never repeat across kinds or adds.
  let busy = rdoc;
  for (let k = 0; k < 6; k++) busy = toggleRange(addHit(busy, 5000 + k * 96, 1), "solos", 6000 + k * 200, 6100 + k * 200);
  const all = [...busy.hits, ...busy.starPower, ...busy.fills, ...busy.solos].map((x) => x.id);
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
  ok(rebuild < 30, `drumTrackFromDoc under 30 ms (${rebuild.toFixed(1)})`);
}

console.log(`${checks} checks, ${roundTrips} round trips over ${charts.length} charts`);
console.log("drum edit: passed");
