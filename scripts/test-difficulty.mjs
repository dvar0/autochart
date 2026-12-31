// The difficulty model on small made-up charts: what it rates, and that harder
// notes come out harder. `npm run test:difficulty`
import assert from "node:assert/strict";
import { rate } from "../src/lib/difficulty/index.js";
import { gameTier } from "../src/data/chartDifficulty.js";
import { convertFiveLaneToProDrums } from "../shared/fiveLaneDrums.js";

const RESOLUTION = 192;
const chart = (section, rows) => `[Song]\n{\n  Resolution = ${RESOLUTION}\n}\n[SyncTrack]\n{\n  0 = TS 4\n  0 = B 120000\n}\n[Events]\n{\n}\n[${section}]\n{\n${rows.join("\n")}\n}\n`;
// `count` notes `step` ticks apart (192 is half a second), lanes in turn.
const notes = (count, step, lanes) => Array.from({ length: count }, (_, i) => [lanes[i % lanes.length]].flat().map((lane) => `  ${768 + i * step} = N ${lane} 0`)).flat();
const guitar = (count, step, lanes = [0, 1, 2], part = "guitar") => rate({ part, difficulty: "expert", text: chart(part === "bass" ? "ExpertDoubleBass" : "ExpertSingle", notes(count, step, lanes)) });

for (const part of ["guitar", "bass"]) {
  const slow = guitar(80, 192, [0, 1, 2], part);
  const fast = guitar(320, 48, [0, 1, 2], part);
  assert.equal(slow.part, part);
  assert.deepEqual(Object.keys(slow.axes), ["speed", "chords", "strum", "tech"]);
  assert.ok(fast.overall > slow.overall + 0.5, `${part}: faster is harder`);
  assert.equal(slow.line.length, slow.made.length);
  assert.ok(slow.line.length * slow.step >= 2 + 79 * 0.5, "the line covers the song");
}
assert.ok(guitar(160, 96, [[0, 1], [2, 3]]).axes.chords > guitar(160, 96).axes.chords, "chords count as chords");

// The hardest passage is where the notes are thickest.
const burst = [...notes(40, 192, [0, 1]), ...Array.from({ length: 64 }, (_, i) => `  ${768 + 40 * 192 + i * 24} = N ${i % 4} 0`), ...Array.from({ length: 40 }, (_, i) => `  ${768 + 50 * 192 + i * 192} = N 0 0`)];
const [from, to] = rate({ part: "guitar", difficulty: "expert", text: chart("ExpertSingle", burst) }).peakSpan;
assert.ok(from >= 20 && to <= 28, `hardest at ${from}-${to}`);

// Some charting tools quote every [Song] value.
const plain = chart("ExpertSingle", notes(80, 96, [0, 1, 2]));
const quoted = plain.replace(/Resolution = (\d+)/, 'Offset = "0"\n  Resolution = "$1"');
assert.match(quoted, /Resolution = "192"/);
assert.deepEqual(rate({ part: "guitar", difficulty: "expert", text: quoted }), rate({ part: "guitar", difficulty: "expert", text: plain }));

// Too little to rate, or a difficulty that isn't there.
assert.equal(guitar(1, 192), null);
assert.equal(rate({ part: "guitar", difficulty: "easy", text: chart("ExpertSingle", notes(20, 96, [0])) }), null);

// Drums: five-lane ones rate like the four-lane chart they become.
const beat = chart("ExpertDrums", notes(200, 96, [[0, 2], 2, [1, 4], 5]));
const five = rate({ part: "drums", difficulty: "expert", text: beat, iniText: "[song]\nfive_lane_drums = True\n" });
const four = rate({ part: "drums", difficulty: "expert", text: convertFiveLaneToProDrums(beat, { fiveLaneDrums: true }), iniText: "[song]\npro_drums = True\n" });
assert.deepEqual(Object.keys(five.axes), ["hands", "kick", "coord", "tech"]);
assert.ok(Math.abs(five.overall - four.overall) < 0.3, `five-lane ${five.overall}, four-lane ${four.overall}`);

const sung = (length, jump) => rate({
  part: "vocals",
  vocals: { resolution: RESOLUTION, sync: { bpms: [{ tick: 0, bpm: 120 }] }, lines: [{ phrases: [[0, 20000]], percussion: [], notes: Array.from({ length: 60 }, (_, i) => [i * 320, length, 60 + (i % 2) * jump, "la"]) }] },
});
assert.ok(sung(200, 9).overall > sung(200, 1).overall, "wide jumps are harder to sing");
assert.equal(rate({ part: "vocals", vocals: { resolution: RESOLUTION, lines: [{ phrases: [], notes: [] }] } }), null);

// The games' number, 0 to 6.
assert.deepEqual([0, 1.59, 1.6, 2.8, 4.79, 4.8, 9].map((overall) => gameTier({ overall })), [0, 0, 1, 3, 5, 6, 6]);

console.log("Difficulty checks passed");
