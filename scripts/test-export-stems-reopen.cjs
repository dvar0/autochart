#!/usr/bin/env node
"use strict";

// An export made with part stems ("Mute a part on a miss") writes song.ogg as
// the song minus the charted parts, and each part as its own file. Opening
// that folder again must give the project the whole song back, so its audio
// and the separation tables it carries agree:
//   - autochart.json names the stems the song audio leaves out;
//   - the import sums them back in (and keeps the tables), or, when it can't,
//     keeps song.ogg, drops the tables and says so;
//   - a plain Clone Hero multitrack folder (song.ogg + guitar.ogg + drums.ogg)
//     mixes its standard stems into the full song;
//   - the desktop mix (bundled FFmpeg) and the browser sum give back the
//     original, lead-in included.

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { resolveFfmpegPath } = require("../electron/ffmpegPath.cjs");
const { mixStemFiles } = require("../electron/stemExport.cjs");

const RATE = 44100;

function floatWav(left, right) {
  const frames = left.length;
  const buffer = Buffer.alloc(44 + frames * 8);
  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + frames * 8, 4);
  buffer.write("WAVE", 8);
  buffer.write("fmt ", 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(3, 20);
  buffer.writeUInt16LE(2, 22);
  buffer.writeUInt32LE(RATE, 24);
  buffer.writeUInt32LE(RATE * 8, 28);
  buffer.writeUInt16LE(8, 32);
  buffer.writeUInt16LE(32, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(frames * 8, 40);
  for (let i = 0; i < frames; i += 1) {
    buffer.writeFloatLE(left[i], 44 + i * 8);
    buffer.writeFloatLE(right[i], 48 + i * 8);
  }
  return buffer;
}

function ffmpeg(args, input = undefined) {
  const result = spawnSync(resolveFfmpegPath(), ["-hide_banner", "-loglevel", "error", "-y", ...args], {
    input,
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.status !== 0) throw new Error(`ffmpeg ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout;
}

function decodeStereo(file) {
  const raw = ffmpeg(["-i", file, "-ac", "2", "-ar", String(RATE), "-f", "f32le", "pipe:1"]);
  return new Float32Array(raw.buffer, raw.byteOffset, Math.floor(raw.length / 4));
}

function tone(frequency, frames, leadIn, gain) {
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  for (let i = leadIn; i < frames; i += 1) {
    left[i] = gain * Math.sin((2 * Math.PI * frequency * i) / RATE);
    right[i] = gain * Math.cos((2 * Math.PI * frequency * i) / RATE);
  }
  return { left, right };
}

(async () => {
  const projectFile = await import("../shared/projectFile.js");
  const { importSongFolder } = await import("../src/services/songImport.js");
  const { sumStereo } = await import("../src/services/stemMix.js");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "autochart-stems-reopen-"));
  try {
    // autochart.json names the stems the song audio leaves out.
    const chartText = "[Song]\n{\n  Resolution = 192\n}\n[SyncTrack]\n{\n  0 = B 120000\n}\n[ExpertSingle]\n{\n  0 = N 0 0\n}\n";
    const record = {
      source: "generated",
      meta: { title: "Stems", artist: "Test" },
      settings: { difficulty: "expert" },
      versions: [{ id: "take", source: "generated", settings: { difficulty: "expert" }, chart: { text: chartText } }],
    };
    const withStems = JSON.parse(await projectFile.buildProjectFile(record, {
      version: record.versions[0], chartText, stemSets: ["htdemucs"], songStems: ["guitar", "drums", "../evil"],
    }));
    assert.deepEqual(withStems.songStems, ["guitar", "drums"], "only part stems are listed");
    const whole = JSON.parse(await projectFile.buildProjectFile(record, { version: record.versions[0], chartText, stemSets: ["htdemucs"] }));
    assert.equal(whole.songStems, undefined, "an export without stems says nothing");
    assert.equal(projectFile.songStemFiles(whole, ["song.ogg", "guitar.ogg"]), null, "its song audio is the whole song");
    assert.deepEqual(projectFile.songStemFiles(withStems, ["Song.ogg", "Guitar.OGG", "drums.wav"]), { stems: ["Guitar.OGG", "drums.wav"], missing: [] });
    assert.deepEqual(projectFile.songStemFiles(withStems, ["song.ogg", "guitar.ogg"]), { stems: ["guitar.ogg"], missing: ["drums"] });

    // The folder import routes the files to the mix.
    const file = (data, name) => new File([data], name);
    const ogg = (name) => file("OggS", name);
    const tables = file(new Uint8Array([1, 2, 3]), projectFile.tablesFileName("htdemucs"));
    const exportFolder = (project, stems) => [
      file(chartText, "notes.chart"), file("[song]\nname = Stems", "song.ini"),
      file(JSON.stringify(project), projectFile.PROJECT_FILE), tables, ogg("song.ogg"), ...stems.map(ogg),
    ];
    const calls = [];
    const mixStems = async (song, stems) => {
      calls.push([song.name, stems.map((stem) => stem.name)]);
      return file("mixed", "song.flac");
    };
    const reopened = await importSongFolder(exportFolder(withStems, ["guitar.ogg", "drums.ogg"]), { mixStems });
    assert.deepEqual(calls, [["song.ogg", ["guitar.ogg", "drums.ogg"]]], "song.ogg and its stems are mixed");
    assert.equal(reopened.audioBlob.name, "song.flac", "the project's audio is the whole song");
    assert.deepEqual(reopened.restore.tables.map((table) => table.stemSet), ["htdemucs"], "its separation comes back");

    calls.length = 0;
    const missing = await importSongFolder(exportFolder(withStems, ["guitar.ogg"]), { mixStems });
    assert.equal(calls.length, 0, "no mix without every stem");
    assert.equal(missing.audioBlob.name, "song.ogg");
    assert.deepEqual(missing.restore.tables, [], "tables of the whole song don't fit song.ogg alone");
    assert(missing.warnings.some((warning) => /couldn't be put back/.test(warning)), "the import says the audio is missing parts");

    const failed = await importSongFolder(exportFolder(withStems, ["guitar.ogg", "drums.ogg"]), {
      mixStems: async () => { throw new Error("decode failed"); },
    });
    assert.equal(failed.audioBlob.name, "song.ogg", "a failed mix keeps song.ogg");
    assert.deepEqual(failed.restore.tables, []);

    calls.length = 0;
    const plain = await importSongFolder([file(chartText, "notes.chart"), ogg("song.ogg"), ogg("guitar.ogg"), ogg("drums.ogg")], { mixStems });
    assert.deepEqual(calls, [["song.ogg", ["guitar.ogg", "drums.ogg"]]], "a plain Clone Hero multitrack folder is mixed");
    assert.equal(plain.audioBlob.name, "song.flac", "its project audio is the full mix");

    calls.length = 0;
    const oldExport = await importSongFolder(exportFolder(whole, ["guitar.ogg"]), { mixStems });
    assert.equal(calls.length, 0, "an export without stems isn't mixed, even beside stray stems");
    assert.equal(oldExport.audioBlob.name, "song.ogg");
    assert.deepEqual(oldExport.restore.tables.map((table) => table.stemSet), ["htdemucs"]);

    // The browser sum: exact, longest file wins, other rates resampled.
    const summed = sumStereo([
      { left: new Float32Array([0.1, 0.2, 0.3]), right: new Float32Array([0, 0, 0]), sampleRate: RATE },
      { left: new Float32Array([0.5, 0.5]), right: new Float32Array([0.25, 0.25]), sampleRate: RATE },
    ]);
    assert.equal(summed.left.length, 3);
    assert.deepEqual([...summed.left].map((value) => Math.round(value * 100)), [60, 70, 30]);
    assert.deepEqual([...summed.right].map((value) => Math.round(value * 100)), [25, 25, 0]);

    // The desktop mix with the bundled FFmpeg: the song split into "rest" and
    // two stems (half a second of lead-in silence in all of them), encoded as
    // the export encodes them, comes back as the original.
    const frames = RATE * 2;
    const leadIn = RATE / 2;
    const rest = tone(220, frames, leadIn, 0.2);
    const guitar = tone(330, frames, leadIn, 0.2);
    const drums = tone(495, frames, leadIn, 0.2);
    const original = { left: new Float32Array(frames), right: new Float32Array(frames) };
    for (let i = 0; i < frames; i += 1) {
      original.left[i] = rest.left[i] + guitar.left[i] + drums.left[i];
      original.right[i] = rest.right[i] + guitar.right[i] + drums.right[i];
    }
    const sources = [];
    for (const [name, audio] of [["song", rest], ["guitar", guitar], ["drums", drums]]) {
      const target = path.join(root, `${name}.ogg`);
      ffmpeg(["-f", "wav", "-i", "pipe:0", "-c:a", "libvorbis", "-q:a", "5", target], floatWav(audio.left, audio.right));
      sources.push(target);
    }
    const mixed = path.join(root, "mixed.flac");
    await mixStemFiles(sources, mixed);
    const back = decodeStereo(mixed);
    assert(Math.abs(back.length / 2 - frames) < RATE * 0.01, `the mix keeps the song's length (${back.length / 2} frames)`);
    let signal = 0;
    let noise = 0;
    let leadInPeak = 0;
    for (let i = 0; i < Math.min(frames, back.length / 2); i += 1) {
      for (const [want, got] of [[original.left[i], back[2 * i]], [original.right[i], back[2 * i + 1]]]) {
        signal += want * want;
        noise += (want - got) ** 2;
        if (i < leadIn - RATE / 20) leadInPeak = Math.max(leadInPeak, Math.abs(got));
      }
    }
    const snr = 10 * Math.log10(signal / noise);
    assert(snr > 25, `the mix is the original up to the Vorbis encode (SNR ${snr.toFixed(1)} dB)`);
    assert(leadInPeak < 0.01, "the lead-in stays silent and in place");
    console.log(`export stems reopen checks passed (desktop mix SNR ${snr.toFixed(1)} dB)`);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
