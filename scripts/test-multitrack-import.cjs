#!/usr/bin/env node
"use strict";

// Multitrack Clone Hero / YARG folder import: standard stems (backing
// song.<ext>, guitar/rhythm/bass/keys/vocals, split drums/vocals) are summed
// into the project's full song instead of importing one instrument.
//
// Covers:
//   - an actual notes.mid/.midi (+notes.chart) folder with four stems and no
//     backing song file;
//   - a backing song.<ext> plus stems, split drums/vocals, >5 sources and
//     mixed formats/case;
//   - exclusions (preview/crowd/unrelated audio), alternate-format dedupe,
//     single-file/custom-mix fallbacks and failure errors;
//   - the desktop IPC/renderer source cap and Electron fallback to the
//     browser mixer for in-memory/archive Files;
//   - real audio content summed by the desktop FFmpeg mixer with >5 tracks.

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const fsSync = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { resolveFfmpegPath } = require("../electron/ffmpegPath.cjs");
const { mixStemFiles, MAX_MIX_SOURCES: DESKTOP_MAX } = require("../electron/stemExport.cjs");

const RATE = 44100;
const CHART = [
  "[Song]",
  "{",
  '  Name = "Multitrack Test"',
  '  Artist = "Harness"',
  "  Resolution = 192",
  "  Offset = 0",
  "}",
  "[SyncTrack]",
  "{",
  "  0 = TS 4",
  "  0 = B 120000",
  "}",
  "[Events]",
  "{",
  '  0 = E "section Intro"',
  "}",
  "[ExpertSingle]",
  "{",
  "  0 = N 0 0",
  "  192 = N 1 0",
  "}",
  "[ExpertDrums]",
  "{",
  "  0 = N 0 0",
  "  192 = N 1 0",
  "}",
  "[ExpertDoubleBass]",
  "{",
  "  0 = N 0 0",
  "  192 = N 0 0",
  "}",
  "",
].join("\n");

function file(data, name) {
  return new File([data], name);
}

function ogg(name) {
  return file("OggS", name);
}

function spyMixer(resultName = "mixed.flac") {
  const calls = [];
  const mixStems = async (song, stems) => {
    calls.push([song.name, stems.map((stem) => stem.name)]);
    return file("mixed", resultName);
  };
  return { calls, mixStems };
}

function ffmpegDecodeStereo(input) {
  const result = spawnSync(resolveFfmpegPath(), [
    "-hide_banner", "-loglevel", "error", "-i", input,
    "-ac", "2", "-ar", String(RATE), "-f", "f32le", "pipe:1",
  ], { maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`ffmpeg decode failed: ${result.stderr}`);
  return new Float32Array(result.stdout.buffer, result.stdout.byteOffset, Math.floor(result.stdout.length / 4));
}

function pcmWav(leftValue, rightValue, frames) {
  const dataBytes = frames * 4;
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write("WAVE", 8);
  buffer.write("fmt ", 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(2, 22);
  buffer.writeUInt32LE(RATE, 24);
  buffer.writeUInt32LE(RATE * 4, 28);
  buffer.writeUInt16LE(4, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(dataBytes, 40);
  const left = Math.round(leftValue * 0x7fff);
  const right = Math.round(rightValue * 0x7fff);
  for (let i = 0; i < frames; i += 1) {
    buffer.writeInt16LE(left, 44 + i * 4);
    buffer.writeInt16LE(right, 44 + i * 4 + 2);
  }
  return buffer;
}

(async () => {
  const { chartToMidi } = await import("../shared/chartMidi.js");
  const { importSongFolder, folderAudioPlan } = await import("../src/services/songImport.js");
  const { mixSongStems, MAX_MIX_SOURCES: RENDERER_MAX } = await import("../src/services/stemMix.js");

  assert.equal(DESKTOP_MAX, RENDERER_MAX, "desktop and renderer share the source cap");
  assert.equal(DESKTOP_MAX, 16, "sufficient room for split drums/vocals while bounded");
  const mainSource = fsSync.readFileSync(path.join(__dirname, "..", "electron", "main.cjs"), "utf8");
  assert.match(mainSource, /tokens\.length < 2 \|\| tokens\.length > MAX_MIX_SOURCES/,
    "the desktop IPC uses the bounded source cap, not the old 5-file cap");
  assert.doesNotMatch(mainSource, /tokens\.length > 5\b/, "the old 5-file cap is gone");

  const midiBytes = chartToMidi(CHART).bytes;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "autochart-multitrack-"));

  try {
    // ---- actual notes.midi + four stems, no backing song.<ext> ----
    {
      const mixer = spyMixer();
      const imported = await importSongFolder([
        file(midiBytes, "notes.midi"),
        file("bass", "BASS.WAV"),
        file("drums", "Drums.FLAC"),
        file("guitar", "Guitar.ogg"),
        file("vocals", "Vocals.mp3"),
      ], { mixStems: mixer.mixStems });
      assert.deepEqual(mixer.calls, [
        ["Guitar.ogg", ["BASS.WAV", "Vocals.mp3", "Drums.FLAC"]],
      ], "notes.midi with four stems mixes all four, not just one instrument");
      assert.equal(imported.audioBlob.name, "mixed.flac", "the project audio is the mixed song");
      assert.ok(imported.track.notes.length >= 1, "the MIDI chart still opens");
      assert.ok(imported.meta.title, "metadata comes from the MIDI/chart");
    }

    // ---- notes.chart backing song + four stems, split drums/vocals, >5 sources ----
    {
      const mixer = spyMixer();
      const imported = await importSongFolder([
        file(CHART, "notes.chart"),
        file("bass", "song.ogg"),
        file("guitar", "Guitar.flac"),
        file("bass", "Bass.wav"),
        file("keys", "Keys.wav"),
        file("rhythm", "Rhythm.ogg"),
        file("d1", "drums_1.ogg"),
        file("d2", "drums_2.WAV"),
        file("d3", "DRUMS_3.flac"),
        file("d4", "drums_4.mp3"),
        file("v1", "vocals_1.ogg"),
        file("v2", "vocalS_2.wav"),
        file("preview", "preview.ogg"),
        file("crowd", "crowd.wav"),
        file("unrelated", "other.ogg"),
      ], { mixStems: mixer.mixStems });
      const expected = [
        "song.ogg", "Guitar.flac", "Rhythm.ogg", "Bass.wav", "Keys.wav",
        "vocals_1.ogg", "vocalS_2.wav",
        "drums_1.ogg", "drums_2.WAV", "DRUMS_3.flac", "drums_4.mp3",
      ];
      assert.equal(mixer.calls.length, 1, "one mix for the folder");
      assert.equal(mixer.calls[0][0], "song.ogg", "backing goes first");
      assert.deepEqual([mixer.calls[0][0], ...mixer.calls[0][1]], expected,
        "all standard stems, including split drums/vocals, mixed in order; preview/crowd/unrelated excluded");
      assert.equal(imported.audioBlob.name, "mixed.flac");
    }

    // ---- notes.mid + case/format mix and no backing ----
    {
      const mixer = spyMixer("mix.wav");
      const imported = await importSongFolder([
        file(midiBytes, "notes.mid"),
        ogg("guitar.ogg"), ogg("bass.ogg"), ogg("drums.ogg"), ogg("vocals.ogg"),
      ], { mixStems: mixer.mixStems });
      assert.deepEqual(mixer.calls, [["guitar.ogg", ["bass.ogg", "vocals.ogg", "drums.ogg"]]]);
      assert.equal(imported.audioBlob.name, "mix.wav");
    }

    // ---- alternate formats / duplicate spellings collapse to one per stem ----
    {
      const mixer = spyMixer();
      await importSongFolder([
        file(CHART, "notes.chart"),
        ogg("song.ogg"), file("mp3", "song.mp3"),
        ogg("Guitar.OGG"), file("mp3", "guitar.mp3"),
        file("flac", "Bass.flac"), file("wav", "bass.wav"),
        ogg("drums_1.ogg"), file("flac", "drums1.flac"),
        file("wav", "Drums_2.wav"),
      ], { mixStems: mixer.mixStems });
      assert.deepEqual([mixer.calls[0][0], ...mixer.calls[0][1]], [
        "song.ogg", "Guitar.OGG", "Bass.flac", "drums_1.ogg", "Drums_2.wav",
      ], "alternate formats pick one preferred file per logical stem");
    }
    {
      const mixer = spyMixer();
      const single = await importSongFolder([
        file(CHART, "notes.chart"), ogg("Guitar.ogg"), file("wav", "guitar.wav"),
      ], { mixStems: mixer.mixStems });
      assert.equal(mixer.calls.length, 0, "duplicate formats of one stem don't trigger a mix");
      assert.equal(single.audioBlob.name, "Guitar.ogg", "the single preferred stem stays as is");
    }

    // ---- single-file and custom full-mix fallbacks; exclusions ----
    {
      const mixer = spyMixer();
      const single = await importSongFolder([
        file(CHART, "notes.chart"), ogg("song.ogg"),
      ], { mixStems: mixer.mixStems });
      assert.equal(mixer.calls.length, 0, "a single song.ogg isn't sent through the mixer");
      assert.equal(single.audioBlob.name, "song.ogg");

      const custom = await importSongFolder([
        file(CHART, "notes.chart"), ogg("preview.ogg"), file("flac", "Some Song.flac"), file("mp3", "crowd.mp3"),
      ], { mixStems: mixer.mixStems });
      assert.equal(mixer.calls.length, 0, "a custom full mix isn't mixed");
      assert.equal(custom.audioBlob.name, "Some Song.flac");

      const customOverLoneStem = await importSongFolder([
        file(CHART, "notes.chart"), ogg("guitar.ogg"), file("flac", "Full Song.flac"),
      ], { mixStems: mixer.mixStems });
      assert.equal(mixer.calls.length, 0);
      assert.equal(customOverLoneStem.audioBlob.name, "Full Song.flac",
        "a custom full mix keeps its old precedence over a lone stem");

      const loneStem = await importSongFolder([
        file(CHART, "notes.chart"), ogg("guitar.ogg"), ogg("preview.ogg"), ogg("crowd.ogg"),
      ], { mixStems: mixer.mixStems });
      assert.equal(mixer.calls.length, 0, "a lone stem still opens as a single file");
      assert.equal(loneStem.audioBlob.name, "guitar.ogg");

      await assert.rejects(importSongFolder([
        file(CHART, "notes.chart"), ogg("preview.ogg"), ogg("crowd.ogg"),
      ], { mixStems: mixer.mixStems }), /No audio file found/,
      "preview and crowd audio alone aren't a song");
    }

    // ---- failures never fall back to one instrument ----
    {
      const names = ["bass.ogg", "guitar.ogg"];
      await assert.rejects(importSongFolder([
        file(CHART, "notes.chart"), ...names.map((name) => ogg(name)),
      ], { mixStems: async () => { throw new Error("decode failed"); } }),
      (error) => {
        assert.match(error.message, /Couldn't mix this song folder's audio tracks/);
        assert.match(error.message, /guitar\.ogg/);
        assert.match(error.message, /bass\.ogg/);
        assert.match(error.message, /valid audio/);
        assert.match(String(error.cause?.message), /decode failed/);
        return true;
      });
      await assert.rejects(importSongFolder([
        file(CHART, "notes.chart"), ogg("bass.ogg"), ogg("guitar.ogg"),
      ], { mixStems: async () => null }), /Couldn't mix this song folder's audio tracks/);
      // A folder with too many recognized stems gets a clear error before mixing.
      const tooMany = Array.from({ length: DESKTOP_MAX + 1 }, (_, i) => ogg(`drums_${i + 1}.ogg`));
      let called = false;
      await assert.rejects(importSongFolder([
        file(CHART, "notes.chart"), ...tooMany,
      ], { mixStems: async () => { called = true; return file("x", "x.ogg"); } }),
      /too many audio tracks to mix \(17\).*up to 16/);
      assert.equal(called, false, "over-limit folders don't reach the mixer");
    }

    // ---- duplicate formats of one stem still count as one in the plan ----
    {
      const plan = folderAudioPlan([
        ogg("Guitar.ogg"), file("wav", "guitar.wav"), ogg("bass.ogg"),
      ]);
      assert.equal(plan.kind, "mix");
      assert.deepEqual(plan.files.map((entry) => entry.name), ["Guitar.ogg", "bass.ogg"]);
    }

    // ---- desktop/mock bridge sends >5 tokens; synthetic Files use the browser mixer ----
    {
      const previousWindow = global.window;
      const previousOffline = global.OfflineAudioContext;
      try {
        const bridged = Array.from({ length: 9 }, (_, i) => file("audio", `f${i}.ogg`));
        let sentTokens = null;
        global.window = {
          autochart: {
            platform: "linux",
            files: {
              registerLibraryAsset: async (f, role) => {
                assert.equal(role, "audio");
                return { token: `token:${f.name}` };
              },
            },
            library: {
              isAvailable: () => true,
              mixSongStems: async ({ tokens }) => {
                sentTokens = tokens;
                return { token: "mixed-token", name: "song.flac", mime: "audio/flac", size: 123 };
              },
            },
          },
        };
        const mixed = await mixSongStems(bridged[0], bridged.slice(1));
        assert.equal(sentTokens.length, 9, "the renderer registers all nine split-stem inputs");
        assert.deepEqual(mixed, {
          selectedFileToken: "mixed-token", name: "song.flac", type: "audio/flac", size: 123,
        });
        await assert.rejects(
          mixSongStems(bridged[0], Array.from({ length: DESKTOP_MAX }, (_, i) => file("x", `x${i}.ogg`))),
          /at most 16 files/,
          "the renderer also enforces the bounded cap"
        );

        // Archive/in-memory Files have no native path -> browser mixer fallback.
        let electronMixCalls = 0;
        global.window = {
          autochart: {
            platform: "linux",
            files: { registerLibraryAsset: async () => null },
            library: {
              isAvailable: () => true,
              mixSongStems: async () => {
                electronMixCalls += 1;
                throw new Error("main process mixer must not receive synthetic files");
              },
            },
          },
        };
        global.OfflineAudioContext = class FakeOfflineAudioContext {
          constructor(channels, length, sampleRate) {
            assert.equal(channels, 2);
            this.sampleRate = sampleRate;
          }
          async decodeAudioData(arrayBuffer) {
            const bytes = new Uint8Array(arrayBuffer);
            const value = bytes[0] / 100;
            const frames = bytes[1];
            const left = Float32Array.from({ length: frames }, () => value);
            const right = Float32Array.from({ length: frames }, () => value / 2);
            return {
              numberOfChannels: 2,
              sampleRate: this.sampleRate,
              length: frames,
              getChannelData: (channel) => (channel === 0 ? left : right),
            };
          }
        };
        const synthetic = await mixSongStems(
          file(new Uint8Array([50, 3]), "song.ogg"),
          [file(new Uint8Array([20, 2]), "guitar.ogg")]
        );
        assert.equal(electronMixCalls, 0, "synthetic files take the browser mixer");
        assert.equal(synthetic.name, "song.wav");
        assert.equal(synthetic.type, "audio/wav");
        const wav = await synthetic.arrayBuffer();
        const view = new DataView(wav);
        const frames = (wav.byteLength - 44) / 4;
        assert.equal(frames, 3, "the browser mix spans the longest source");
        const left = [0, 1, 2].map((i) => view.getInt16(44 + i * 4, true) / 0x7fff);
        const right = [0, 1, 2].map((i) => view.getInt16(44 + i * 4 + 2, true) / 0x7fff);
        for (let i = 0; i < 2; i += 1) {
          assert.ok(Math.abs(left[i] - 0.7) < 0.002, `left summed sample ${i}: ${left[i]}`);
          assert.ok(Math.abs(right[i] - 0.35) < 0.002, `right summed sample ${i}: ${right[i]}`);
        }
        assert.ok(Math.abs(left[2] - 0.5) < 0.002, "a shorter stem contributes silence at the end");
        assert.ok(Math.abs(right[2] - 0.25) < 0.002, "right keeps its shorter contribution aligned");
      } finally {
        if (previousWindow === undefined) delete global.window;
        else global.window = previousWindow;
        if (previousOffline === undefined) delete global.OfflineAudioContext;
        else global.OfflineAudioContext = previousOffline;
      }
    }

    // ---- real desktop FFmpeg mix with >5 tracks verifies content ----
    {
      const frames = 5000;
      const sources = [];
      let expectedLeft = 0;
      let expectedRight = 0;
      const values = [
        [0.01, -0.01], [0.02, 0.02], [0.03, -0.03], [0.04, 0.04], [0.05, -0.05],
        [0.06, 0.06], [0.07, -0.07], [0.08, 0.08], [0.09, -0.09],
      ];
      for (const [index, [left, right]] of values.entries()) {
        const source = path.join(root, `source-${index}.wav`);
        await fs.writeFile(source, pcmWav(left, right, frames));
        sources.push(source);
        expectedLeft += left;
        expectedRight += right;
      }
      const mixed = path.join(root, "mixed.flac");
      await mixStemFiles(sources, mixed);
      const pcm = ffmpegDecodeStereo(mixed);
      assert.equal(pcm.length / 2, frames, "the desktop mix keeps the song length");
      // Measure around the middle, away from any codec frame edge.
      const at = 2000;
      assert.ok(Math.abs(pcm[2 * at] - expectedLeft) < 0.001,
        `left sums all nine tracks (${pcm[2 * at]} vs ${expectedLeft})`);
      assert.ok(Math.abs(pcm[2 * at + 1] - expectedRight) < 0.001,
        `right sums all nine tracks (${pcm[2 * at + 1]} vs ${expectedRight})`);
    }

    console.log("multitrack import checks passed (MIDI + four stems, backing/splits, exclusions, cap, browser/desktop mixes)");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
