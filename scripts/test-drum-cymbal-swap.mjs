// Checks for swapping blue and green cymbals (engine/lib/onnx/drumTokens.mjs):
// the swap happens in what is written and shown, and the tokens the model
// writes, or reads back for Inpaint, stay in the usual layout.
//
//   node scripts/test-drum-cymbal-swap.mjs

import assert from "node:assert/strict";
import {
  DRUM_BASE, DRUM_COMBOS, FL_ACT, FL_NONE, FILL_BASE, LANE_BASE,
  comboHit, comboId, drumBoardNotes, drumChartText, drumNoteLines, drumRegionLines, dynToken,
  mergeFillLane, readDrumBeatDiffusionStream, spliceDrumTrackNotes, splitDrumStream, swapHitCymbals,
} from "../engine/lib/onnx/drumTokens.mjs";
import { joinStream } from "../engine/lib/onnx/beatLanes.mjs";
import { POS_BASE } from "../engine/lib/onnx/chartEventStream.mjs";
import { chartFromTokens } from "../engine/lib/onnx/pipeline.mjs";
import {
  buildGenerationSettings, controlsFromSavedGeneration, DEFAULT_GENERATION_CONTROLS, takeSwapsCymbals,
} from "../src/data/generationSettings.js";
import { effectiveTranscriberGeneration, normalizeTranscriberSettings } from "../engine/lib/transcriberSettings.mjs";

const SWAP = { swapCymbals: true };
const RES = 192;
const TOM = 1;
const CYM = 2;

// ---- the rule, on hits [kick, red, yellow, blue, green] ----
const swapped = (b, g) => swapHitCymbals([0, 0, 0, b, g])[0].slice(3);
assert.deepEqual(swapped(CYM, 0), [0, CYM], "a blue cymbal goes to green");
assert.deepEqual(swapped(0, CYM), [CYM, 0], "a green cymbal goes to blue");
assert.deepEqual(swapped(CYM, CYM), [CYM, CYM], "two cymbals stay two cymbals");
assert.deepEqual(swapped(CYM, TOM), [TOM, CYM], "a tom in the cymbal's way takes the other pad");
assert.deepEqual(swapped(TOM, CYM), [CYM, TOM], "and the other way round");
for (const toms of [[TOM, 0], [0, TOM], [TOM, TOM], [0, 0]]) {
  assert.deepEqual(swapped(...toms), toms, "toms with no blue or green cymbal stay");
}
for (let id = 0; id < DRUM_COMBOS; id += 1) {
  const hit = comboHit(id);
  const dyn = hit.slice(1).map((v, i) => (v ? (i % 2) + 1 : 0));
  const [once, onceDyn] = swapHitCymbals(hit, dyn);
  assert.deepEqual(once.slice(0, 3), hit.slice(0, 3), "kick, red and yellow never change");
  assert.deepEqual([...once].sort(), [...hit].sort(), "no note is lost or added");
  once.slice(1).forEach((v, i) => assert.equal(Boolean(onceDyn[i]), Boolean(v), "dynamics stay on a pad that is hit"));
  assert.deepEqual(swapHitCymbals(once, onceDyn), [hit, dyn], "swapping twice gives the hit back");
}

// ---- a chart ----
const instant = (pos, hit, dyn = [0, 0, 0, 0], lane = null) => {
  const d = dynToken(dyn);
  return [POS_BASE + pos, DRUM_BASE + comboId(hit), ...(d == null ? [] : [d]), ...(lane == null ? [] : [LANE_BASE + lane])];
};
const notes = [
  [...instant(0, [1, 0, 0, 0, CYM], [0, 0, 0, 2]), ...instant(24, [0, 0, 0, CYM, 0], [0, 0, 0, 1])], // crash accent; ride
  [...instant(0, [0, 1, 0, CYM, TOM], [0, 0, 1, 2]), ...instant(24, [0, 0, CYM, 0, 0])], // ride ghost + floor tom accent
  // a roll on the blue tom, with cymbals over it
  [...instant(0, [0, 0, 0, TOM, CYM], undefined, 0), ...instant(12, [0, 0, 0, TOM, 0], undefined, 0), ...instant(24, [0, 0, 0, CYM, 0], undefined, 0)],
  [...instant(0, [2, 0, TOM, TOM, TOM])],
  // a swell on the crash
  [...instant(0, [0, 0, 0, 0, CYM], undefined, 1), ...instant(24, [0, 0, 0, 0, CYM], undefined, 1)],
  [...instant(0, [0, 1, 0, 0, 0]), ...instant(36, [0, 0, 0, CYM, CYM], [0, 0, 2, 0])],
];
const beats = notes.map((beat, i) => mergeFillLane(beat, i === 3 ? [FL_ACT, POS_BASE, FILL_BASE + 2] : [FL_NONE]));
const options = { resolution: RES, syncLines: ["0 = TS 4", "0 = B 120000"], tokenFormat: "drum_combo_v7" };
const usual = drumChartText(beats, options);
const swap = drumChartText(beats, { ...options, ...SWAP });
const linesAt = (text, tick) => text.split("\n").map((l) => l.trim()).filter((l) => l.startsWith(`${tick} = N `)).map((l) => Number(l.split(" ")[3])).sort((a, b) => a - b);

assert.deepEqual(linesAt(usual.text, 0), [0, 4, 37, 68]);
assert.deepEqual(linesAt(swap.text, 0), [0, 3, 36, 67], "the crash goes to blue with its accent");
assert.deepEqual(linesAt(swap.text, 96), [4, 68], "the ride goes to green");
assert.deepEqual(linesAt(usual.text, 192), [1, 3, 4, 37, 42, 67]);
assert.deepEqual(linesAt(swap.text, 192), [1, 3, 4, 36, 43, 68], "ride over the floor tom: the tom goes to blue, each with its dynamic");
assert.deepEqual(linesAt(swap.text, 576), linesAt(usual.text, 576), "toms alone stay");
assert.deepEqual(linesAt(usual.text, 1104), [3, 4, 36, 67, 68]);
assert.deepEqual(linesAt(swap.text, 1104), [3, 4, 37, 67, 68], "both cymbals: the dynamics trade places");
assert.equal(swap.hitCount, usual.hitCount);
assert.equal(swap.noteLineCount, usual.noteLineCount);
const rest = (text) => text.split("\n").filter((l) => !/= N (3|4|36|37|42|43|67|68) /.test(l));
assert.deepEqual(rest(swap.text), rest(usual.text), "timing, other pads, star power, fills, rolls and swells are the same");
for (const code of [64, 65, 66]) assert.match(usual.text, new RegExp(`= S ${code} `), `the chart has an S ${code} to check`);
assert.equal(drumChartText(beats, { ...options, swapCymbals: false }).text, usual.text, "off is the same as before");

// ---- the engine's way in, and the live views ----
const prefix = [4];
const tokens = joinStream(prefix, beats);
const kept = [...tokens];
const engineChart = chartFromTokens({ tokens, nBeats: beats.length, difficulty: "expert", instrument: "drums", ...options, ...SWAP });
assert.equal(engineChart.text, drumChartText(splitDrumStream(tokens), { ...options, ...SWAP }).text);
assert.deepEqual(tokens, kept, "the model's tokens aren't touched");
assert.deepEqual(engineChart.events[1], [0, 24, [0, 0, 0, 0, CYM]], "the report's events match the chart");
assert.deepEqual(drumNoteLines(beats, RES, SWAP).slice(0, 3), [[0, 0, 0], [0, 3, 0], [0, 67, 0]]);
assert.deepEqual(drumBoardNotes(beats[0]), [[0, 24, 0, 4], [24, 4, 0, 2]]);
assert.deepEqual(drumBoardNotes(beats[0], SWAP), [[0, 20, 0, 2], [24, 8, 0, 4]]);

// ---- Inpaint: the model reads the same notes either way ----
const readOptions = { nBeats: beats.length, prefix, tokenFormat: "drum_combo_v7" };
const fromUsual = readDrumBeatDiffusionStream(usual.text, "expert", readOptions);
const fromSwap = readDrumBeatDiffusionStream(swap.text, "expert", { ...readOptions, ...SWAP });
assert.deepEqual(fromSwap, fromUsual, "a swapped chart reads back in the usual layout");
// refilling a span with what the model wrote there gives the swapped chart back
const region = drumRegionLines(beats, 0, 2, RES, "drum_combo_v7", SWAP);
const spliced = spliceDrumTrackNotes(swap.text, "expert", [{ startTick: 0, endTick: 2 * RES, ...region }]);
assert.deepEqual(spliced.trim().split("\n").sort(), swap.text.trim().split("\n").sort(), "refilled notes match the rest of the take");

// ---- the setting ----
const job = (value) => ({ generation: { controls: {}, resolved: value === undefined ? {} : { swapCymbals: value } } });
assert.equal(normalizeTranscriberSettings(job(), null).swapCymbals, false, "off unless asked for");
const on = normalizeTranscriberSettings(job(true), null);
assert.equal(on.swapCymbals, true);
const saved = effectiveTranscriberGeneration(job(true), on);
assert.equal(saved.controls.swapCymbals, true, "the take remembers it");
assert.equal(saved.resolved.swapCymbals, true);

// the app's toggle, through a run and back
const run = (controls, part) => buildGenerationSettings({ controls: { ...DEFAULT_GENERATION_CONTROLS, ...controls }, part }).generation;
const plain = run({}, "drums");
assert.ok(!("swapCymbals" in plain.resolved) && !("swapCymbals" in plain.controls), "off adds nothing to a run");
const drumsRun = run(SWAP, "drums");
assert.equal(normalizeTranscriberSettings({ generation: drumsRun }, null).swapCymbals, true, "a drums run asks for it");
assert.equal(drumsRun.modified, true);
assert.equal(controlsFromSavedGeneration(drumsRun).swapCymbals, true, "Use settings brings it back");
assert.equal(controlsFromSavedGeneration(plain).swapCymbals, false);
for (const part of ["guitar", "bass", "vocals"]) {
  const other = run(SWAP, part);
  assert.deepEqual(other.resolved, run({}, part).resolved, `${part} runs the same with it on`);
  assert.equal(other.modified, run({}, part).modified);
  assert.equal(normalizeTranscriberSettings({ generation: other }, null).swapCymbals, false);
  assert.equal(controlsFromSavedGeneration(other).swapCymbals, true, `saving with ${part} keeps the drums' choice`);
}
const take = { source: "generated", settings: { generation: drumsRun } };
assert.equal(takeSwapsCymbals(take), true);
assert.equal(takeSwapsCymbals({ ...take, settings: { ...take.settings, difficulty: "hard", model: "Edited" } }), true, "an edited copy too");
assert.equal(takeSwapsCymbals({ source: "generated", settings: { generation: plain } }), false);
assert.equal(takeSwapsCymbals({ source: "imported-chart", settings: { difficulty: "expert" } }), false, "never an imported chart");

console.log("drum cymbal swap: all checks passed");
