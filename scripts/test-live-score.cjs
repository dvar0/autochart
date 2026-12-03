#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const { beatsMapEvent, framePower, mixLevels, stemLevels, roundTimes } = require("../engine/lib/onnx/songMap.mjs");
const { mergeSongMap, progressAt } = require("../src/pages/generate/liveScore.js");
const { mergeScoreEvent, nextCommitCount, scoreStatus, vocalPitchRange } = require("../src/pages/generate/liveDiffusion.js");
const { vocalBoardNotes, vocalGrid, NOTE_BASE, SLIDE_BASE, LEN_BASE, PHRASE_TOKEN, ONSET_TOKEN, TALKY_TOKEN } = require("../engine/lib/onnx/vocalTokens.mjs");
const { POS_BASE } = require("../engine/lib/onnx/chartEventStream.mjs");

const RATE = 100;
const sine = (length, amp) => Float32Array.from({ length }, (_, i) => amp * Math.sin(i * 0.3));

// Stretches of a separation meet exactly: no frame is lost or sent twice.
{
  const row = sine(RATE * 30, 0.2);
  const stops = [0, 700, 1400, 2100, 3000];
  let next = 0;
  for (let i = 0; i + 1 < stops.length; i += 1) {
    const { first, power } = framePower([row], RATE, stops[i], stops[i + 1], { rate: 10 });
    assert.equal(first, next, "each stretch starts where the last one ended");
    next = first + power.length;
  }
  assert.equal(next, 300);
}

// Overlap-add weights are divided out, so a running separation reads as its result.
{
  const row = sine(RATE * 2, 0.2);
  const plain = framePower([row], RATE, 0, row.length, { rate: 10 }).power;
  const weighted = framePower([row.map((v) => v * 2)], RATE, 0, row.length, { rate: 10, weights: new Float32Array(row.length).fill(2) }).power;
  plain.forEach((value, i) => assert.ok(Math.abs(value - weighted[i]) < 1e-6));
}

// Folded stems take their sources' energy; silence stays at zero.
{
  const loud = Float32Array.of(0.04);
  const quiet = Float32Array.of(0.01);
  const levels = stemLevels(
    { other: quiet, piano: loud, drums: new Float32Array(1) },
    { stems: ["drums", "other"], stemFold: { other: ["other", "piano"] } },
  );
  assert.equal(levels.drums[0], 0);
  assert.ok(levels.other[0] > stemLevels({ piano: loud }, { stems: ["piano"] }).piano[0]);
  assert.equal(mixLevels([new Float32Array(RATE)], RATE, 10).every((v) => v === 0), true);
}

assert.deepEqual(roundTimes([-0.2, 0.12345]), [0.123]);

const mix = { type: "song_map", kind: "mix", rate: 10, seconds: 10, levels: new Array(100).fill(100) };
const stage = (name, extra = {}) => ({ type: "stage", stage: name, status: "running", ...extra });
const stemsAt = (from, length, value = 50) => ({
  type: "song_map",
  kind: "stems",
  from,
  levels: { guitar: new Array(length).fill(value), drums: new Array(length).fill(value) },
});

// A first run: progress eases, stems fill in, a repeated piece changes nothing.
{
  let map = mergeSongMap(null, stage("demucs"), 0);
  assert.equal(map.phase, "split");
  map = mergeSongMap(map, mix, 1);
  map = mergeSongMap(map, stemsAt(0, 40), 2);
  map = mergeSongMap(map, stage("demucs", { progress: 0.4 }), 2);
  assert.equal(map.stemFrames, 40);
  map = mergeSongMap(map, stemsAt(0, 40), 3);
  assert.equal(map.stemFrames, 40);
  assert.equal(map.stems.guitar[39], 50);
  assert.equal(map.stems.guitar[40], 0);
  assert.equal(progressAt(map.split, 1e6), 0.4);
  map = mergeSongMap(map, stage("demucs", { progress: 0.2 }), 500);
  assert.equal(progressAt(map.split, 1e6) >= 0.4, true, "the position never goes back");
}

// Steady steps glide at a steady speed, trail by about one step, and never stop between steps.
{
  let map = mergeSongMap(null, stage("demucs"), 0);
  map = mergeSongMap(map, mix, 0);
  let previous = 0;
  for (let i = 1; i <= 10; i += 1) {
    const at = i * 200;
    if (i > 2) {
      const before = progressAt(map.split, at - 1);
      assert.ok(before < (i - 1) / 10, "the shown position trails the newest step");
      assert.ok(before > (i - 2.5) / 10, "it trails by about one step");
      assert.ok(before > previous, "still moving when the next step lands");
      previous = before;
    }
    map = mergeSongMap(map, stage("demucs", { progress: i / 10 }), at);
  }
  // The last glide moves at about the run's own speed (0.1 per 200 ms).
  const speed = (progressAt(map.split, 2150) - progressAt(map.split, 2000)) / 150;
  assert.ok(Math.abs(speed - 0.1 / 200) < 0.1 / 200 * 0.15, `steady speed, got ${speed}`);
  assert.equal(progressAt(map.split, 1e6), 1);
}

// A reused separation arrives whole and gets one quick pass.
{
  let map = mergeSongMap(null, mix, 0);
  map = mergeSongMap(map, stemsAt(0, 100), 10);
  assert.equal(map.stemFrames, 100);
  assert.equal(progressAt(map.split, 10), 0);
  assert.equal(progressAt(map.split, 1e6), 1);
}

// Pieces too long for the song are cut, and a map doesn't need stems.
{
  let map = mergeSongMap(null, mix, 0);
  map = mergeSongMap(map, stemsAt(90, 50), 1);
  assert.equal(map.stemFrames, 100);
  const lite = mergeSongMap(null, stage("demucs", { status: "skipped" }), 0);
  assert.equal(lite.noStems, true);
}

// A model download isn't the separation.
assert.equal(mergeSongMap(null, stage("demucs", { downloading: true }), 0).phase, "read");

// Rough beats skip the last chunk's overlap; the final grid replaces them and stays.
{
  let map = mergeSongMap(null, mix, 0);
  map = mergeSongMap(map, { type: "song_map", kind: "beats", from: 1, beats: [1, 2, 3], downbeats: [1] }, 1);
  map = mergeSongMap(map, { type: "song_map", kind: "beats", from: 2, beats: [2.01, 3.02, 4], downbeats: [1.01, 4] }, 2);
  assert.deepEqual(map.beats, [1, 2, 3, 4]);
  assert.deepEqual(map.downbeats, [1, 4]);
  map = mergeSongMap(map, { type: "song_map", kind: "beats", final: true, beats: [1.1, 2.1], downbeats: [1.1] }, 3);
  assert.deepEqual(map.beats, [1.1, 2.1]);
  map = mergeSongMap(map, { type: "song_map", kind: "beats", from: 3, beats: [9], downbeats: [] }, 4);
  assert.deepEqual(map.beats, [1.1, 2.1]);
}

// The diffusion beat finder: each step shows its window's beats so far without
// settling them; a finished window adds its beats and marks how far is settled.
{
  const step = (from, n, beats) => beatsMapEvent({ index: from, total: 2, window: from === 1 ? [0, 5] : [5, 10], partial: true, step: n, steps: 8, beats, downbeats: [] });
  let map = mergeSongMap(null, mix, 0);
  const first = step(1, 1, [2.5]);
  assert.equal(first.progress, 1 / 16);
  map = mergeSongMap(map, first.event, 1);
  assert.equal(map.windowed, true);
  assert.deepEqual(map.beats, []);
  assert.deepEqual(map.beatWindow.beats, [2.5]);
  map = mergeSongMap(map, step(1, 2, [0.5, 2.5, 4]).event, 2);
  assert.equal(map.beatWindow.at, 1, "the same window keeps when it lit up");
  const done = beatsMapEvent({ index: 1, total: 2, window: [0, 5], beats: [0.5, 1.5, 2.5, 4], downbeats: [0.5] });
  assert.equal(done.progress, 1 / 2);
  map = mergeSongMap(map, done.event, 3);
  assert.deepEqual(map.beats, [0.5, 1.5, 2.5, 4]);
  assert.equal(map.beatReached, 5);
  assert.equal(map.beatWindow.settled, true);
  map = mergeSongMap(map, step(2, 1, [7]).event, 4);
  assert.equal(map.beatWindow.index, 2);
  assert.equal(map.beatWindow.settled, false);
  assert.equal(map.beatWindow.at, 4);
  // The standard finder's events carry no window and keep the plain pass.
  assert.equal(mergeSongMap(null, { type: "song_map", kind: "beats", from: 1, beats: [1], downbeats: [] }, 0).windowed, false);
}

// Stages move the phase; other events leave the map alone.
{
  let map = mergeSongMap(null, stage("timing", { progress: 0.5 }), 0);
  assert.equal(map.phase, "beat");
  map = mergeSongMap(map, stage("transcription"), 1);
  assert.equal(map.phase, "warm");
  assert.equal(mergeSongMap(map, { type: "log", message: "x" }, 2), map);
}

// A diffusion run: the plan starts the score, a step sets notes and ghosts, a
// redraw hands bars back with their old notes kept, done clears the working state.
{
  assert.equal(mergeScoreEvent(null, { kind: "step" }, 0), null);
  const beatTimes = Array.from({ length: 9 }, (_, i) => i / 2);
  let score = mergeScoreEvent(null, { kind: "plan", nBeats: 8, beatTimes, bars: [0, 4], sectionTypes: ["verse"] }, 0);
  assert.equal(score.phase, "loading");
  assert.deepEqual(score.bars, [[0, 4], [4, 8]]);
  score = mergeScoreEvent(score, { kind: "layout", from: 0, marks: [[0, 1, 0, 0], [0, 0, 0, 0]], stars: [[0, 2]] }, 1);
  assert.equal(score.written, 2);
  assert.deepEqual(scoreStatus(score), ["Planning the song · bar {bar} of {bars}", { bar: 1, bars: 2 }]);
  const note = [0, 1, 0, 0];
  score = mergeScoreEvent(score, { kind: "step", round: 0, step: 1, total: 2, set: [[0, [note]]], ghosts: [[1, [note], -1]] }, 2);
  assert.deepEqual(score.notes[0], [note]);
  assert.equal(score.ghosts[1][1], -1);
  assert.deepEqual(scoreStatus(score), ["Writing notes · {done} of {total} beats · {notes} notes", { done: 1, total: 8, notes: 1 }]);
  assert.deepEqual(score.next, [1], "the surest proposal is the next one set");
  score = mergeScoreEvent(score, { kind: "redraw", round: 1, picked: [[0, 4]], repeats: [] }, 3);
  assert.equal(score.notes[0], null);
  assert.deepEqual(score.prev[0], [note]);
  assert.equal(scoreStatus(score)[0], "Rewriting 1 bar · {notes} notes");
  assert.deepEqual(score.next, []);
  const other = [0, 2, 0, 0];
  score = mergeScoreEvent(score, { kind: "step", round: 1, step: 1, total: 2, set: [[0, [other]], [2, [note]]], ghosts: [[1, [note], -0.5], [3, [note], -2]] }, 4);
  assert.equal(score.rewritten[0], true, "a rewrite that differs is marked");
  assert.equal(score.sureness[0], 0);
  score = mergeScoreEvent(score, { kind: "step", round: 1, step: 2, total: 2, set: [], ghosts: [[1, [other], -0.5], [3, [note], -2]] }, 5);
  assert.equal(score.ghostChangedAt[1], 5, "a changed proposal is marked");
  assert.equal(score.ghostChangedAt[3], -1);
  assert.equal(score.pace, 1);
  assert.deepEqual(score.next, [1, 3], "the last step sets everything left");
  score = mergeScoreEvent(score, { kind: "done" }, 6);
  assert.equal(score.phase, "done");
  assert.equal(score.redraw, null);
  assert.equal(score.prev[0], null);
}

// A long song's sliding window: a window event sets score.window, the first
// step after it marks it started, the next window replaces it, done clears it,
// and a plan resets it.
{
  const beatTimes = Array.from({ length: 33 }, (_, i) => i / 2);
  let score = mergeScoreEvent(null, { kind: "plan", nBeats: 32, beatTimes, bars: [0, 8, 16, 24], sectionTypes: null }, 0);
  assert.equal(score.window, null, "a plan leaves no window");
  score = mergeScoreEvent(score, { kind: "window", index: 0, total: 2, from: 0, to: 16 }, 1);
  assert.deepEqual(
    [score.window.index, score.window.total, score.window.from, score.window.to, score.window.at, score.window.finished, score.window.started],
    [0, 2, 0, 16, 1, false, false],
  );
  const note = [0, 1, 0, 0];
  score = mergeScoreEvent(score, { kind: "step", round: 0, step: 1, total: 4, set: [[0, [note]]], ghosts: [[1, [note], -1]] }, 2);
  assert.equal(score.window.started, true, "the first step after a window marks it started");
  assert.equal(score.window.stepAt, 2);
  assert.equal(score.window.index, 0, "the step doesn't move the window");
  score = mergeScoreEvent(score, { kind: "step", round: 0, step: 2, total: 4, set: [[1, [note]]], ghosts: [] }, 2.5);
  assert.equal(score.window.stepAt, 2, "only the window's first step marks when it started");
  // the window ends in a revision: its bars must not linger into the next window
  score = mergeScoreEvent(score, { kind: "check", round: 1 }, 2.6);
  score = mergeScoreEvent(score, { kind: "redraw", round: 1, picked: [[0, 8]], repeats: [[8, 16]] }, 2.7);
  assert.ok(score.redraw && score.phase === "redraw");
  score = mergeScoreEvent(score, { kind: "window", index: 1, total: 2, from: 16, to: 32 }, 3);
  assert.deepEqual([score.window.index, score.window.from, score.window.to, score.window.started], [1, 16, 32, false], "the next window replaces it");
  assert.equal(score.redraw, null, "the last window's revision bars leave with it");
  assert.deepEqual([score.phase, score.phaseAt], ["draft", 3], "a new window reads as writing notes");
  score = mergeScoreEvent(score, { kind: "window", index: 2, total: 2, from: 32, to: 32, finished: true }, 4);
  assert.equal(score.window.finished, true, "the last window is flagged finished");
  assert.equal(score.window.to, 32, "the finished window is clamped to the song");
  score = mergeScoreEvent(score, { kind: "done" }, 5);
  assert.equal(score.window, null, "done clears the window");
  score = mergeScoreEvent(score, { kind: "window", index: 0, total: 3, from: 0, to: 12 }, 6);
  assert.ok(score.window && score.window.total === 3);
  score = mergeScoreEvent(score, { kind: "plan", nBeats: 32, beatTimes, bars: [0, 8, 16, 24], sectionTypes: null }, 7);
  assert.equal(score.window, null, "a plan resets the window");
}

// A vocals run's beat: POS [PHRASE] (ONSET | TALKY LEN | NOTE p LEN | SLIDE p LEN)
// becomes [position, pitch, length, kind (0 sung, 1 slide, 2 talky, 3 onset),
// phrase start], the way the full grid reads it.
{
  const pos = (n) => POS_BASE + n;
  const sung = (pitch) => NOTE_BASE + pitch - 36;
  const slide = (pitch) => SLIDE_BASE + pitch - 36;
  const beat = [pos(0), PHRASE_TOKEN, sung(60), LEN_BASE + 10, pos(24), slide(64), LEN_BASE + 8, pos(36), TALKY_TOKEN, LEN_BASE + 6, pos(44), ONSET_TOKEN];
  assert.deepEqual(vocalBoardNotes(beat), [
    [0, 60, 16, 0, 1],
    [24, 64, 12, 1, 0],
    [36, 0, 8, 2, 0],
    [44, 0, 0, 3, 0],
  ]);
  // it agrees with the full grid on what each note is, where it starts and how long it lasts
  const whole = vocalGrid([beat]);
  assert.deepEqual(whole.map(([slot, length, pitch, kind, phrase]) => [slot, pitch, length, ["sung", "slide", "talky", "onset"].indexOf(kind), phrase ? 1 : 0]), vocalBoardNotes(beat));
  // a missing length is a beat; a note needs a position; a note cuts the one before it short
  assert.deepEqual(vocalBoardNotes([pos(10), sung(50)]), [[10, 50, 48, 0, 0]]);
  assert.deepEqual(vocalBoardNotes([sung(50), LEN_BASE + 3]), []);
  assert.deepEqual(vocalBoardNotes([pos(0), sung(50), LEN_BASE + 20, pos(10), sung(52), LEN_BASE + 1]), [[0, 50, 10, 0, 0], [10, 52, 2, 0, 0]]);
  assert.deepEqual(vocalBoardNotes([]), []);
}

// The score takes a vocals run: the plan keeps the instrument, steps and redraws carry
// the vocal notes like any others, and the board's pitch range fits what is sung.
{
  const beatTimes = Array.from({ length: 9 }, (_, i) => i / 2);
  let score = mergeScoreEvent(null, { kind: "plan", nBeats: 8, beatTimes, bars: [0, 4], sectionTypes: null, instrument: "vocals" }, 0);
  assert.equal(score.instrument, "vocals");
  assert.equal(mergeScoreEvent(null, { kind: "plan", nBeats: 2, beatTimes: [0, 1, 2], bars: [], instrument: "drums" }, 0).instrument, "drums");
  assert.equal(mergeScoreEvent(null, { kind: "plan", nBeats: 2, beatTimes: [0, 1, 2], bars: [] }, 0).instrument, "guitar");
  assert.equal(vocalPitchRange(score), null, "nothing sung yet");
  const a = [[0, 60, 24, 0, 1], [24, 62, 24, 1, 0]];
  const b = [[0, 0, 24, 2, 0]];
  const c = [[0, 71, 48, 0, 0]];
  score = mergeScoreEvent(score, { kind: "step", round: 0, step: 1, total: 2, set: [[0, a], [1, b]], ghosts: [[2, c, -0.4], [3, [[0, 55, 12, 0, 0]], -2]] }, 1);
  assert.deepEqual(score.notes[0], a);
  assert.deepEqual(score.notes[1], b);
  assert.equal(score.noteCount, 3);
  assert.equal(score.setCount, 2);
  assert.deepEqual(vocalPitchRange(score), [53, 73], "padded two semitones around 55..71 (talky notes have no pitch)");
  assert.deepEqual(vocalPitchRange({ notes: [[[0, 60, 12, 0, 0]]], ghosts: [] }), [54, 66], "never narrower than an octave");
  assert.deepEqual(vocalPitchRange({ notes: [[[0, 0, 12, 3, 0]]], ghosts: [null] }), null);
  // a changed pitch is a different note, a changed phrase start too
  score = mergeScoreEvent(score, { kind: "redraw", round: 1, picked: [[0, 2]], repeats: [] }, 2);
  assert.equal(score.notes[0], null);
  score = mergeScoreEvent(score, { kind: "step", round: 1, step: 1, total: 1, set: [[0, [[0, 60, 24, 0, 0], a[1]]], [1, b]], ghosts: [] }, 3);
  assert.equal(score.rewritten[0], true, "a rewrite that only moves the phrase start is a change");
  assert.equal(score.rewritten[1], false);
}

// The next step sets what the cosine schedule frees, at least one, and the last sets the rest.
assert.equal(nextCommitCount(100, 4, 1, 92), 92 - Math.floor(100 * Math.cos(Math.PI / 4)));
assert.equal(nextCommitCount(100, 4, 3, 10), 10);
assert.equal(nextCommitCount(100, 4, 4, 5), 5);
assert.equal(nextCommitCount(100, 100, 1, 100), 1);
assert.equal(nextCommitCount(100, 4, 1, 0), 0);

// The browser's real job path sends the board's data too, not only the desktop engine.
{
  const jobs = require("node:fs").readFileSync(require("node:path").join(__dirname, "../engine/web/jobs.mjs"), "utf8");
  for (const kind of ["mix", "stems", "beats"]) {
    assert.ok(jobs.includes(`type: "song_map", kind: "${kind}"`), `web jobs send the ${kind} map`);
  }
}

// The vocals run streams its steps to the board, and its generator asks for the board.
{
  const fs = require("node:fs");
  const path = require("node:path");
  const pipeline = fs.readFileSync(path.join(__dirname, "../engine/lib/onnx/pipeline.mjs"), "utf8");
  assert.ok(pipeline.includes("diffusionEvents(onDiffusion, null, vocalBoardNotes, VOCAL_INSTRUMENT)"), "vocals stream board notes");
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "../engine/manifest.json"), "utf8"));
  for (const generator of manifest.generators.filter((g) => ["drums", "bass", "vocals"].includes(g.capabilities?.instrument))) {
    assert.equal(generator.capabilities.liveScore, true, `${generator.id} keeps the live board`);
  }
}

console.log("Live score checks passed.");
