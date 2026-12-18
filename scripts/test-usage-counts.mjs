// Usage counts: the pure field helpers, what an export counts as, what an
// edit session counts, and the desktop gate (nothing before the notice,
// nothing when it's off, nothing outside packaged runs without a counts
// endpoint). Run with
//   npm run test:usage-counts
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const fields = await import("../shared/usageFields.js");
const events = await import("../shared/usageEvents.js");
const countsModule = await import("../electron/usageCounts.cjs");
const { createUsageCounts } = countsModule.default ?? countsModule;

// ----- the pure helpers: a few fixed answers each -----

assert.equal(fields.modelName("autochart.fretformer.v3-guitar-onnx"), "fretformer.v3-guitar-onnx");
assert.equal(fields.modelName(""), "unknown");

assert.equal(fields.minutesRange(30), "0-1");
assert.equal(fields.minutesRange(95), "1-2");
assert.equal(fields.minutesRange(1500), "20+");
assert.equal(fields.minutesRange(-1), "unknown");
assert.equal(fields.minutesRange(Number.NaN), "unknown");

assert.equal(fields.songLengthRange(30), "0-1");
assert.equal(fields.songLengthRange(240), "3-5");
assert.equal(fields.songLengthRange(600), "8+");
assert.equal(fields.songLengthRange(0), "unknown");

assert.equal(fields.changesRange(0), null);
assert.equal(fields.changesRange(1), "1-10");
assert.equal(fields.changesRange(10), "1-10");
assert.equal(fields.changesRange(11), "11-50");
assert.equal(fields.changesRange(50), "11-50");
assert.equal(fields.changesRange(51), "50+");

assert.equal(fields.languageCode("ja"), "ja");
assert.equal(fields.languageCode("en"), "en");
assert.equal(fields.languageCode(""), "unknown");
assert.equal(fields.languageCode("de"), "other");

assert.equal(fields.partName(""), "guitar");
assert.equal(fields.partName("drums"), "drums");
assert.equal(fields.partName("keys"), "guitar");

assert.equal(fields.difficultyName("Expert"), "expert");
assert.equal(fields.difficultyName("all"), "all");
assert.equal(fields.difficultyName(""), "expert");

// A native crash of the engine process is an engine crash, not "other".
assert.equal(fields.failureReason({ message: "Engine exited with code 137. See /tmp/log" }), "engine_crashed");
assert.equal(fields.failureReason({ message: "Engine was stopped by SIGKILL." }), "engine_crashed");
assert.equal(fields.failureReason({ code: "decode_failed" }), "decode_failed");
assert.equal(fields.failureReason({ message: "something odd" }), "other");

assert.equal(fields.stageName("Demucs"), "demucs");
assert.equal(fields.stageName("not a stage!"), "unknown");

// ----- what an export counts as -----

// A .chart with notes in the given guitar difficulties.
function guitarChart(difficulties) {
  const name = (difficulty) => difficulty[0].toUpperCase() + difficulty.slice(1) + "Single";
  return [
    "[Song]", "{", "  Resolution = 192", "}",
    "[SyncTrack]", "{", "  0 = TS 4/4", "  0 = B 120000", "}",
    "[Events]", "{", "}",
    ...difficulties.flatMap((difficulty) => [`[${name(difficulty)}]`, "{", "  0 = N 0 0", "  480 = N 1 0", "}"]),
  ].join("\n");
}

function trackChart(track, difficulties) {
  return guitarChart(difficulties).replaceAll("Single", track);
}

const generatedTake = (id, difficulty, generatorId, text) => ({
  id,
  source: "generated",
  settings: { difficulty },
  meta: { generatorId },
  chart: { text },
});

// Guitar only: one generated take in its slot.
{
  const record = {
    versions: [generatedTake("gen1", "expert", "autochart.fretformer.v3-guitar-onnx", guitarChart(["expert"]))],
    arrangements: [{ id: "arr_final", slots: { easy: "", medium: "", hard: "", expert: "gen1" } }],
    parts: {},
  };
  const counts = fields.exportCounts(record, { format: "sng" });
  assert.deepEqual(counts.exported, { format: "sng", parts: "guitar" });
  assert.deepEqual(counts.takes, [
    { part: "guitar", difficulty: "expert", source: "generated", model: "fretformer.v3-guitar-onnx" },
  ]);
}

// Guitar, bass and drums: one inpainted slot (kept Inpaint areas), one hand
// edit on a generated take, and an edited part take.
{
  const record = {
    versions: [
      generatedTake("gen1", "expert", "autochart.fretformer.v3-guitar-onnx", guitarChart(["expert"])),
      {
        id: "edit1", parentId: "gen1", source: "generated", settings: { difficulty: "expert" },
        meta: { edited: true, editedFromId: "gen1" }, chart: { text: guitarChart(["expert"]) },
      },
      {
        id: "edit2", parentId: "gen1", source: "generated", settings: { difficulty: "expert" },
        meta: { edited: true, editedFromId: "gen1" }, editHistory: { redos: [{ active: 0 }] },
        chart: { text: guitarChart(["expert"]) },
      },
      generatedTake("genhard", "hard", "autochart.fretformer.v3-guitar-onnx", guitarChart(["hard"])),
    ],
    arrangements: [{ id: "arr_final", slots: { easy: "", medium: "", hard: "genhard", expert: "edit2" } }],
    parts: {
      drums: {
        takes: [generatedTake("d1", "expert", "autochart.fretformer.v3-drums-onnx", trackChart("Drums", ["expert"]))],
        slots: { expert: "d1" },
      },
      bass: {
        takes: [
          generatedTake("b1", "medium", "autochart.fretformer.v3-bass-onnx", trackChart("DoubleBass", ["medium"])),
          {
            id: "bedit", parentId: "b1", source: "generated", settings: { difficulty: "medium" },
            meta: { edited: true, editedFromId: "b1" }, chart: { text: trackChart("DoubleBass", ["medium"]) },
          },
        ],
        slots: { medium: "bedit" },
      },
    },
  };
  const counts = fields.exportCounts(record, { format: "zip" });
  assert.deepEqual(counts.exported, { format: "zip", parts: "bass+drums+guitar" });
  assert.deepEqual(counts.takes, [
    { part: "guitar", difficulty: "expert", source: "inpainted", model: "fretformer.v3-guitar-onnx" },
    { part: "guitar", difficulty: "hard", source: "generated", model: "fretformer.v3-guitar-onnx" },
    { part: "drums", difficulty: "expert", source: "generated", model: "fretformer.v3-drums-onnx" },
    { part: "bass", difficulty: "medium", source: "edited", model: "fretformer.v3-bass-onnx" },
  ]);
}

// An inpainted part take (drums, bass): kept Inpaint areas count as
// "inpainted" with the base take's model, with or without hand edits on top.
{
  const bassTakes = [
    generatedTake("b1", "expert", "autochart.fretformer.v3-bass-onnx", trackChart("DoubleBass", ["expert"])),
    {
      id: "binpaint", parentId: "b1", source: "generated", settings: { difficulty: "expert" },
      meta: { edited: true, editedFromId: "b1", inpainted: true }, chart: { text: trackChart("DoubleBass", ["expert"]) },
    },
  ];
  assert.deepEqual(fields.partTakeCounts(bassTakes[1], bassTakes), {
    source: "inpainted", model: "fretformer.v3-bass-onnx",
  });
  const drumTakes = [
    generatedTake("d1", "hard", "autochart.fretformer.v3-drums-onnx", trackChart("Drums", ["hard"])),
    {
      id: "dredo", parentId: "d1", source: "generated", settings: { difficulty: "hard" },
      meta: { edited: true, editedFromId: "d1" }, editHistory: { redos: [{ active: 0 }] },
      chart: { text: trackChart("Drums", ["hard"]) },
    },
  ];
  assert.deepEqual(fields.partTakeCounts(drumTakes[1], drumTakes), {
    source: "inpainted", model: "fretformer.v3-drums-onnx",
  });
  // The same takes through an export's slot counting.
  const record = {
    versions: [],
    arrangements: [],
    parts: {
      bass: { takes: bassTakes, slots: { expert: "binpaint" } },
      drums: { takes: drumTakes, slots: { hard: "dredo" } },
    },
  };
  const counts = fields.exportCounts(record, { format: "sng" });
  assert.deepEqual(counts.takes, [
    { part: "drums", difficulty: "hard", source: "inpainted", model: "fretformer.v3-drums-onnx" },
    { part: "bass", difficulty: "expert", source: "inpainted", model: "fretformer.v3-bass-onnx" },
  ]);
}

// An imported song: its guitar tracks are imported takes, whatever edits.
{
  const record = {
    versions: [{ id: "imported", source: "imported-chart", chart: { text: guitarChart(["expert", "hard"]) } }],
    arrangements: [],
    parts: {},
  };
  const counts = fields.exportCounts(record, { format: "folder" });
  assert.deepEqual(counts.exported, { format: "folder", parts: "guitar" });
  assert.deepEqual(counts.takes, [
    { part: "guitar", difficulty: "expert", source: "imported", model: "none" },
    { part: "guitar", difficulty: "hard", source: "imported", model: "none" },
  ]);
}

// Vocals from lyrics with times: one take for every difficulty, no model.
{
  const record = {
    versions: [],
    arrangements: [],
    parts: {
      vocals: {
        takes: [{ id: "lyr1", source: "generated", settings: { difficulty: "expert" }, vocals: { source: "lyrics", lines: [{ notes: [[0, 480, 60, "la"]] }] } }],
        slots: { easy: "lyr1", medium: "lyr1", hard: "lyr1", expert: "lyr1" },
      },
    },
  };
  const counts = fields.exportCounts(record, { format: "sng" });
  assert.deepEqual(counts.exported, { format: "sng", parts: "vocals" });
  assert.deepEqual(counts.takes, [
    { part: "vocals", difficulty: "all", source: "lyrics", model: "none" },
  ]);
}

// Imported vocals (a notes.mid's): counted, as imported.
{
  const record = {
    versions: [],
    arrangements: [],
    parts: { vocals: { imported: { lines: [{ notes: [[0, 480, 60, "la"]] }] } } },
  };
  const counts = fields.exportCounts(record, { format: "folder" });
  assert.deepEqual(counts.takes, [
    { part: "vocals", difficulty: "all", source: "imported", model: "none" },
  ]);
}

// Every value an export produces is a fixed short word on the event's list.
{
  const record = {
    versions: [
      generatedTake("gen1", "expert", "autochart.fretformer.v3-guitar-onnx", guitarChart(["expert"])),
    ],
    arrangements: [{ id: "arr_final", slots: { expert: "gen1" } }],
    parts: {
      vocals: {
        takes: [{
          ...generatedTake("v1", "expert", "autochart.fretformer.v3-vocals-large-onnx", guitarChart(["expert"])),
          vocals: { lines: [{ notes: [[0, 480, 60, "la"]] }] },
        }],
        slots: { expert: "v1" },
      },
    },
  };
  const counts = fields.exportCounts(record, { format: "sng" });
  for (const take of [...counts.takes, counts.exported]) {
    const event = take.part ? "take_exported" : "exported";
    const allowed = events.USAGE_EVENTS[event];
    for (const [key, value] of Object.entries(take)) {
      assert.ok(allowed.includes(key), `${event} allows ${key}`);
      assert.match(String(value), events.FIELD_VALUE, `${event}.${key} = ${value}`);
    }
  }
  assert.equal(counts.takes.length, 2);
  assert.ok(counts.takes.some((take) => take.part === "vocals"), "vocals are covered too");
  // Rock Band 3 packs count as the "rb3-pack" format.
  const packCounts = fields.exportCounts(record, { format: "rb3-pack" });
  assert.deepEqual(packCounts.exported, { format: "rb3-pack", parts: "guitar+vocals" });
  assert.match("rb3-pack", events.FIELD_VALUE, "rb3-pack passes usage field validation");
}

// ----- edit_saved sessions (src/services/usageCounts.js) -----

// The service counts through the app's bridge when there is one; a fake one
// records what would go out. (Undo and redo never reach editOp: the editors
// only call it for ops that would push an undo entry.)
{
  const editSent = [];
  const listen = () => {};
  globalThis.window = {
    addEventListener: listen,
    removeEventListener: listen,
    autochart: { platform: "desktop", usage: { count: (payload) => editSent.push(payload) } },
  };
  globalThis.document = { addEventListener: listen, documentElement: {} };
  // Timers the module starts on import (a stale-run re-check): cleared after,
  // so the test ends instead of waiting them out.
  const realSetTimeout = globalThis.setTimeout;
  const timers = [];
  globalThis.setTimeout = (...args) => {
    const timer = realSetTimeout(...args);
    timers.push(timer);
    return timer;
  };
  try {
    const ui = await import("../src/services/usageCounts.js");
    const guitarFields = { part: "guitar", difficulty: "expert", source: "generated", model: "fretformer.v3-guitar-onnx" };

    // One count per session, the ops as a range. The "Edit N" copy that takes
    // over mid-session keeps the take the session opened: its fields stay.
    ui.editOp("t1", guitarFields);
    ui.editOp("t1", { ...guitarFields, source: "edited" });
    ui.editOp("t1", { ...guitarFields, source: "edited" });
    ui.editFlush("t1");
    ui.editFlush("t1"); // A second flush for the same session sends nothing.
    assert.deepEqual(editSent, [{
      event: "edit_saved",
      part: "guitar",
      difficulty: "expert",
      source: "generated",
      model: "fretformer.v3-guitar-onnx",
      changes: "1-10",
    }]);

    // A session that never applied an op sends nothing, whenever it ends.
    ui.editFlush("never-touched");
    assert.equal(editSent.length, 1);

    // Opening another take ends the session that was open, with its count.
    const bassFields = { part: "bass", difficulty: "medium", source: "generated", model: "fretformer.v3-bass-onnx" };
    for (let op = 0; op < 11; op += 1) ui.editOp("t2", bassFields);
    ui.editOp("t3", { part: "vocals", difficulty: "all", source: "lyrics", model: "none" });
    assert.equal(editSent.length, 2);
    assert.equal(editSent[1].part, "bass");
    assert.equal(editSent[1].changes, "11-50");
    ui.editFlush("t3");
    assert.equal(editSent.length, 3);
    assert.deepEqual(editSent[2], {
      event: "edit_saved",
      part: "vocals",
      difficulty: "all",
      source: "lyrics",
      model: "none",
      changes: "1-10",
    });
  } finally {
    globalThis.setTimeout = realSetTimeout;
    for (const timer of timers) clearTimeout(timer);
    delete globalThis.window;
    delete globalThis.document;
  }
}

// ----- the desktop gate -----

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "autochart-usage-"));
try {
  const makeCounts = (over = {}) => {
    const sent = [];
    const counts = createUsageCounts({
      readSettings: async () => ({ usageNoticeSeen: true, shareUsageCounts: true }),
      fetchImpl: async (url, init) => {
        sent.push({ url, body: JSON.parse(init.body) });
        return { status: 204 };
      },
      version: "0.3.0",
      os: "linux",
      arch: "x64",
      endpoint: "https://counts.test/api/count",
      allowed: true,
      userDataPath: tmpRoot,
      ...over,
    });
    return { counts, sent };
  };

  const wait = () => new Promise((resolve) => setTimeout(resolve, 10));

  // Nothing before the notice was answered.
  {
    const { counts, sent } = makeCounts({ readSettings: async () => ({ shareUsageCounts: true }) });
    counts.count("active");
    await wait();
    assert.deepEqual(sent, []);
  }

  // Nothing when the switch is off.
  {
    const { counts, sent } = makeCounts({ readSettings: async () => ({ usageNoticeSeen: true, shareUsageCounts: false }) });
    counts.count("active");
    await wait();
    assert.deepEqual(sent, []);
  }

  // Nothing outside packaged runs without a counts endpoint, and nothing
  // when the endpoint is empty.
  {
    const { counts, sent } = makeCounts({ allowed: false });
    counts.count("active");
    await wait();
    assert.deepEqual(sent, []);
  }
  {
    const { counts, sent } = makeCounts({ endpoint: "" });
    counts.count("active");
    await wait();
    assert.deepEqual(sent, []);
  }

  // A count goes out once the gate is open, with the desktop's own fields
  // and only the ones the event lists.
  {
    const { counts, sent } = makeCounts();
    counts.count("generate_failed", {
      model: "Fretformer.v3-onnx",
      difficulty: "expert",
      part: "guitar",
      engine: "webgpu",
      stage: "demucs",
      reason: "out_of_memory",
      format: "",
      title: "My Song.mp3",
      volume: 11,
    });
    await wait();
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].body, {
      event: "generate_failed",
      app: "desktop",
      version: "0.3.0",
      os: "linux",
      arch: "x64",
      model: "fretformer.v3-onnx",
      difficulty: "expert",
      part: "guitar",
      engine: "webgpu",
      stage: "demucs",
      reason: "out_of_memory",
    });
  }

  // Unknown events send nothing.
  {
    const { counts, sent } = makeCounts();
    counts.count("song_title", { title: "nope" });
    await wait();
    assert.deepEqual(sent, []);
  }

  // One active day per day: counted once, then kept until the day turns.
  {
    const { counts, sent } = makeCounts();
    counts.countActiveDay();
    await wait();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].body.event, "active");
    counts.countActiveDay();
    await wait();
    assert.equal(sent.length, 1);
    // A closed gate remembers nothing either.
    const { counts: closed, sent: closedSent } = makeCounts({
      readSettings: async () => ({}),
      now: () => "2001-02-03",
    });
    closed.countActiveDay();
    await wait();
    assert.deepEqual(closedSent, []);
    const saved = JSON.parse(fs.readFileSync(path.join(tmpRoot, "usage-state.json"), "utf8"));
    assert.notEqual(saved.day, "2001-02-03");
  }

  // A run cut short by quitting leaves a note that the next start counts as
  // interrupted and deletes.
  {
    const { counts, sent } = makeCounts();
    counts.noteRun("job1", { kind: "generate", model: "fretformer.v3-onnx", part: "bass", stage: "transcribe", engine: "webgpu", length: "3-5" });
    counts.noteRun("job2", { kind: "inpaint", model: "fretformer.v2-onnx", part: "guitar", stage: "queued", engine: "", length: "" });
    // A run that finished is forgotten again.
    counts.forgetRun("job2");
    await wait();
    const { counts: next, sent: nextSent } = makeCounts();
    await next.countInterruptedRuns();
    await wait();
    assert.equal(nextSent.length, 1);
    assert.deepEqual(nextSent[0].body, {
      event: "run_interrupted",
      app: "desktop",
      version: "0.3.0",
      os: "linux",
      arch: "x64",
      kind: "generate",
      model: "fretformer.v3-onnx",
      part: "bass",
      stage: "transcribe",
      engine: "webgpu",
      length: "3-5",
      how: "closed",
    });
    assert.equal(fs.existsSync(path.join(tmpRoot, "usage-runs.json")), false);
  }

  // A dev build with no endpoint writes no run notes at all.
  {
    const { counts } = makeCounts({ allowed: false });
    counts.noteRun("job1", { kind: "generate", model: "m", part: "guitar", stage: "", engine: "", length: "" });
    await wait();
    assert.equal(fs.existsSync(path.join(tmpRoot, "usage-runs.json")), false);
  }

  // A model pack that fetched files counts each chart-model generator in it.
  {
    const { counts, sent } = makeCounts();
    counts.modelPack(["autochart.fretformer.v2-onnx", "autochart.fretformer.v2-inpaint-onnx", "autochart.fretformer.v2-onnx"]);
    await wait();
    assert.deepEqual(sent.map((item) => item.body.model).sort(), [
      "fretformer.v2-inpaint-onnx",
      "fretformer.v2-onnx",
    ]);
    assert.ok(sent.every((item) => item.body.event === "model_downloaded"));
  }

  // An export counts once for the song and once per filled slot.
  {
    const { counts, sent } = makeCounts();
    const record = {
      versions: [generatedTake("gen1", "expert", "autochart.fretformer.v3-guitar-onnx", guitarChart(["expert"]))],
      arrangements: [{ id: "arr_final", slots: { expert: "gen1" } }],
      parts: {},
    };
    counts.recordExport(record, "library");
    await wait();
    assert.deepEqual(sent.map((item) => item.body.event), ["exported", "take_exported"]);
    assert.equal(sent[0].body.format, "library");
    assert.equal(sent[0].body.parts, "guitar");
  }
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

console.log("usage counts: passed");
