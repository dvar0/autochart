// Rock Band 3 CON export checks: synthetic projects through the desktop
// exporter (rb-mogg real stems, folder-import stems, separated mel-table
// stems, backing-only full mix, lead-in/Offset sync, and destination/error
// safety), re-imported through electron/rbImport.cjs. Every fixture is
// generated in code; no copyrighted audio, art or chart files live here.
//
//   node scripts/test-rb-export.mjs

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { openStfs, buildStfs } from "../shared/rbStfs.js";
import {
  buildMoggHeader,
  buildOggMap,
  parseMoggHeader,
  planRbExportAudio,
  scanOggPages,
} from "../shared/rbMogg.js";
import {
  decodePngRgba,
  decodeXboxTexRgba,
  encodeRgbaToPng,
  encodeRgbaToXboxTex,
} from "../shared/rbTex.js";
import { buildRbSongDta, generateRbSongId, resolveStfsSongAssets, tierToRbRank } from "../shared/rbSong.js";
import { extractRbSongs, parseDta } from "../shared/rbDta.js";
import { parseRbMilo } from "../shared/rbMilo.js";
import { ALL_RB3_VISEMES } from "../shared/rbLipsync.js";
import { rbMissingRows, mergeMissingOverrides, resetRequestedRuns, rbMissingSongGroups, rbFillPlan, rbMissingQueuePlan } from "../shared/rbMissingQueue.js";
import { Track, bytesToBase64, fileBytes } from "../shared/chartMidi.js";
import { midiToChart } from "../src/lib/chart/midiChart.js";
import { readMidiVocals } from "../src/lib/chart/vocals.js";
import { parseMidi } from "../src/lib/chart/midiFile.js";
import { encodeMelTables, roundMelTables, MEL_TABLES_FILE } from "../engine/lib/onnx/melTables.mjs";
import { melFrequencies } from "../engine/lib/onnx/stemRender.mjs";

const require = createRequire(import.meta.url);
const libraryStore = require("../electron/libraryStore.cjs");
const rbExport = require("../electron/rbExport.cjs");
const rbImport = require("../electron/rbImport.cjs");
const { resolveFfmpegPath } = require("../electron/ffmpegPath.cjs");

let checks = 0;
const eq = (actual, expected, label) => {
  checks += 1;
  assert.deepEqual(actual, expected, label);
};
const ok = (value, label) => {
  checks += 1;
  assert.ok(value, label);
};
const same = (actual, expected, label) => {
  checks += 1;
  assert.strictEqual(actual, expected, label);
};
const close = (actual, expected, epsilon, label) => {
  checks += 1;
  assert.ok(Math.abs(actual - expected) <= epsilon, `${label}: expected ${expected}, got ${actual}`);
};

const RATE = 44100;

function bytes(text) {
  return new TextEncoder().encode(text);
}

function concat(chunks) {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

function wavFloatHeader(sampleRate, channels) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(0xffffffff, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(3, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 4, 28);
  header.writeUInt16LE(channels * 4, 32);
  header.writeUInt16LE(32, 34);
  header.write("data", 36);
  header.writeUInt32LE(0xffffffff, 40);
  return header;
}

function encodeRawChannels({ channels, freqs, seconds, amplitudes = null, rate = RATE }) {
  const frames = Math.round(seconds * rate);
  const pcm = Buffer.alloc(frames * channels * 4);
  for (let frame = 0; frame < frames; frame += 1) {
    for (let ch = 0; ch < channels; ch += 1) {
      const freq = freqs[ch] || freqs[0];
      const amp = amplitudes ? amplitudes[ch] : 0.22;
      pcm.writeFloatLE(amp * Math.sin((2 * Math.PI * freq * frame) / rate), (frame * channels + ch) * 4);
    }
  }
  return pcm;
}

async function encodeOggFromPcm({ channels, freqs, seconds, amplitudes = null, outPath, rampAtMs = null }) {
  const frames = Math.round(seconds * RATE);
  const pcm = Buffer.alloc(frames * channels * 4);
  const rampFrames = Math.round(0.005 * RATE);
  const startFrame = rampAtMs === null ? 0 : Math.round((rampAtMs / 1000) * RATE);
  for (let frame = 0; frame < frames; frame += 1) {
    for (let ch = 0; ch < channels; ch += 1) {
      if (frame < startFrame) continue;
      const freq = freqs[ch] || freqs[0];
      const amp = amplitudes ? amplitudes[ch] : 0.22;
      let env = 1;
      if (rampAtMs !== null) env = Math.min(1, (frame - startFrame + 1) / rampFrames);
      pcm.writeFloatLE(amp * env * Math.sin((2 * Math.PI * freq * frame) / RATE), (frame * channels + ch) * 4);
    }
  }
  const result = spawnSync(resolveFfmpegPath(), [
    "-hide_banner", "-loglevel", "error", "-y",
    "-ignore_length", "1", "-f", "wav", "-i", "pipe:0",
    "-c:a", "libvorbis", "-q:a", "5", outPath,
  ], { input: Buffer.concat([wavFloatHeader(RATE, channels), pcm]), maxBuffer: 16 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`ffmpeg Ogg encode failed: ${result.stderr}`);
  return new Uint8Array(await fs.readFile(outPath));
}

function pcmWavStereo({ freq, seconds, amp = 0.25, phase = 0, startMs = 0 }) {
  const frames = Math.round(seconds * RATE);
  const out = Buffer.alloc(44 + frames * 4);
  out.write("RIFF", 0);
  out.writeUInt32LE(36 + frames * 4, 4);
  out.write("WAVE", 8);
  out.write("fmt ", 12);
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(2, 22);
  out.writeUInt32LE(RATE, 24);
  out.writeUInt32LE(RATE * 4, 28);
  out.writeUInt16LE(4, 32);
  out.writeUInt16LE(16, 34);
  out.write("data", 36);
  out.writeUInt32LE(frames * 4, 40);
  const startFrame = Math.round((startMs / 1000) * RATE);
  for (let frame = 0; frame < frames; frame += 1) {
    const value = frame < startFrame ? 0 : amp * Math.sin((2 * Math.PI * freq * frame) / RATE + phase);
    out.writeInt16LE(Math.round(value * 32767), 44 + frame * 4);
    out.writeInt16LE(Math.round(value * 32767), 44 + frame * 4 + 2);
  }
  return new Uint8Array(out);
}

function decodePcmChannels(filePath, channels) {
  const result = spawnSync(resolveFfmpegPath(), [
    "-hide_banner", "-loglevel", "error", "-i", filePath,
    "-map", "0:a:0", "-vn", "-f", "f32le", "pipe:1",
  ], { maxBuffer: 256 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`ffmpeg decode failed: ${result.stderr}`);
  const samples = new Float32Array(result.stdout.buffer, result.stdout.byteOffset, Math.floor(result.stdout.length / 4));
  return { samples, frames: Math.floor(samples.length / channels), channels };
}

function magnitudeAt(samples, channels, channelIndex, startFrame, frameCount, freq, rate = RATE) {
  let re = 0;
  let im = 0;
  for (let n = 0; n < frameCount; n += 1) {
    const value = samples[(startFrame + n) * channels + channelIndex];
    const angle = (2 * Math.PI * freq * n) / rate;
    re += value * Math.cos(angle);
    im -= value * Math.sin(angle);
  }
  return Math.hypot(re, im) / frameCount * 2;
}

function dominantAt(samples, channels, channelIndex, startFrame, frameCount, freqs) {
  let best = freqs[0];
  let bestMag = -1;
  for (const freq of freqs) {
    const mag = magnitudeAt(samples, channels, channelIndex, startFrame, frameCount, freq);
    if (mag > bestMag) {
      bestMag = mag;
      best = freq;
    }
  }
  return { freq: best, magnitude: bestMag };
}

function rmsAt(samples, channels, channelIndex, startFrame, frameCount) {
  let sum = 0;
  for (let n = 0; n < frameCount; n += 1) {
    const value = samples[(startFrame + n) * channels + channelIndex];
    sum += value * value;
  }
  return Math.sqrt(sum / Math.max(1, frameCount));
}

function firstAudibleMs(samples, channels, channelIndex, threshold = 0.02) {
  for (let frame = 0; frame < samples.length / channels; frame += 1) {
    if (Math.abs(samples[frame * channels + channelIndex]) > threshold) return (frame / RATE) * 1000;
  }
  return Infinity;
}

function sectionChart({
  parts = ["guitar", "bass", "drums", "keys"],
  offset = 0,
  resolution = 192,
  firstTick = 0,
  includeVocalsInChart = false,
} = {}) {
  const lines = [
    "[Song]", "{", '  Name = "RB Export Test"', '  Artist = "Test Artist"', '  Charter = "Tester"', `  Offset = ${offset}`, `  Resolution = ${resolution}`, "}",
    "[SyncTrack]", "{", "  0 = B 120000", "  0 = TS 4 2", "}",
    "[Events]", "{", '  0 = E "section Intro"', `  ${resolution} = E "section Verse 1"`, "}",
  ];
  const add = (section, noteLines) => {
    if (!noteLines.length) return;
    lines.push(`[${section}]`, "{", ...noteLines.map((line) => `  ${line}`), "}");
  };
  const tick2 = firstTick + resolution;
  if (parts.includes("guitar")) {
    add("EasySingle", [`${firstTick} = N 0 0`, `${tick2} = N 1 0`]);
    add("MediumSingle", [`${firstTick} = N 1 0`, `${tick2} = N 2 0`]);
    add("HardSingle", [`${firstTick} = N 7 0`, `${tick2} = N 2 0`, `${firstTick} = S 2 ${resolution}`]);
    add("ExpertSingle", [`${firstTick} = N 2 0`, `${tick2} = N 3 0`, `${firstTick} = E "solo"`, `${tick2} = E "soloend"`]);
  }
  if (parts.includes("bass")) {
    for (const diff of ["Easy", "Medium", "Hard", "Expert"]) {
      add(`${diff}DoubleBass`, [`${firstTick} = N 0 0`, `${tick2} = N 1 0`]);
    }
  }
  if (parts.includes("keys")) {
    for (const diff of ["Easy", "Medium", "Hard", "Expert"]) {
      add(`${diff}Keyboard`, [`${firstTick} = N 0 0`, `${tick2} = N 1 0`]);
    }
  }
  if (parts.includes("drums")) {
    for (const diff of ["Easy", "Medium", "Hard", "Expert"]) {
      add(`${diff}Drums`, [`${firstTick} = N 0 0`, `${tick2} = N 1 0`]);
    }
    add("ExpertDrumsExtra", []);
  }
  return lines.join("\n") + "\n";
}

function fullChart({ offset = 0, parts = ["guitar", "bass", "drums", "keys"], resolution = 192, firstTick = 0 } = {}) {
  const lines = [
    "[Song]", "{", '  Name = "RB Export Test"', '  Artist = "Test Artist"', '  Charter = "Tester"', `  Offset = ${offset}`, `  Resolution = ${resolution}`, "}",
    "[SyncTrack]", "{", "  0 = B 120000", "  0 = TS 4 2", "}",
    "[Events]", "{", '  0 = E "section Intro"', `  ${resolution} = E "section Verse 1"`, "}",
  ];
  const add = (section, noteLines) => {
    lines.push(`[${section}]`, "{", ...noteLines.map((line) => `  ${line}`), "}");
  };
  const tick2 = firstTick + resolution;
  if (parts.includes("guitar")) {
    add("EasySingle", [`${firstTick} = N 0 0`, `${tick2} = N 1 0`]);
    add("MediumSingle", [`${firstTick} = N 1 0`, `${tick2} = N 2 0`]);
    add("HardSingle", [`${firstTick} = N 7 0`, `${tick2} = N 2 0`, `${firstTick} = S 2 ${resolution}`]);
    add("ExpertSingle", [`${firstTick} = N 2 96`, `${tick2} = N 3 0`, `${tick2} = N 6 0`, `${firstTick} = E "solo"`, `${tick2} = E "soloend"`]);
  }
  if (parts.includes("bass")) {
    for (const diff of ["Easy", "Medium", "Hard", "Expert"]) {
      add(`${diff}DoubleBass`, [`${firstTick} = N 0 0`, `${tick2} = N 1 0`]);
    }
  }
  if (parts.includes("keys")) {
    for (const diff of ["Easy", "Medium", "Hard", "Expert"]) {
      add(`${diff}Keyboard`, [`${firstTick} = N 0 0`, `${tick2} = N 1 0`]);
    }
  }
  if (parts.includes("drums")) {
    add("EasyDrums", [`${firstTick} = N 0 0`, `${tick2} = N 1 0`]);
    add("MediumDrums", [`${firstTick} = N 0 0`, `${tick2} = N 1 0`]);
    add("HardDrums", [`${firstTick} = N 0 0`, `${tick2} = N 1 0`]);
    add("ExpertDrums", [
      `${firstTick} = N 0 0`, `${firstTick} = N 2 0`,
      `${tick2} = N 1 0`, `${tick2} = N 3 0`, `${tick2} = N 67 0`,
      `${tick2 + resolution} = N 32 0`,
      `${tick2} = S 64 ${resolution}`,
      `${firstTick} = S 2 ${resolution}`,
    ]);
  }
  return lines.join("\n") + "\n";
}

function vocalsFixture({ harmonies = ["harm2"] } = {}) {
  const lines = [
    {
      id: "lead",
      notes: [[0, 192, 60, "Hello"], [192, 96, 90, "World"], [384, 96, null, "Talk"]],
      phrases: [[0, 288], [384, 96]],
      star: [[100, 200]],
      percussion: [900],
    },
  ];
  if (harmonies.includes("harm2")) {
    lines.push({ id: "harm2", notes: [[0, 192, 55, "Ooh"], [192, 96, 62, "Yeah"]], phrases: [[0, 288]], star: [], percussion: [] });
  }
  if (harmonies.includes("harm3")) {
    lines.push({ id: "harm3", notes: [[0, 192, 52, "Ah"], [192, 96, 59, "Oh"]], phrases: [[0, 288]], star: [], percussion: [] });
  }
  return { resolution: 192, lines };
}

function proGuitarTrack() {
  const track = new Track("PART REAL_GUITAR");
  track.note(0, 96, 96, 96);
  track.note(192, 96, 98, 96);
  return { name: "PART REAL_GUITAR", data: bytesToBase64(Uint8Array.from(track.encode())) };
}

function makeRecord({
  id,
  title = "RB Export Song",
  artist = "Export Artist",
  chartText,
  vocals = null,
  durationSec = 6,
  extraMeta = {},
  extra = {},
}) {
  return {
    schemaVersion: 2,
    id,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    source: "imported-chart",
    status: "charted",
    meta: {
      title,
      artist,
      album: "Test Album",
      year: "2007",
      genre: "Classic Rock",
      charter: "Tester",
      durationSec,
      previewStartMs: 1000,
      albumTrack: 5,
      partTiers: { diff_guitar: 3, diff_bass: 2, diff_drums: 2, diff_keys: 4, diff_vocals: 1, diff_band: 3 },
      ...extraMeta,
    },
    settings: { difficulty: "expert", activeVersionId: "imported" },
    chart: { text: chartText },
    versions: [{ id: "imported", name: "Imported Rock Band", source: "imported-chart", chart: { text: chartText }, settings: { difficulty: "expert" } }],
    arrangements: [],
    ...(vocals ? { parts: { vocals: { imported: vocals } } } : {}),
    otherTracks: {
      resolution: 192,
      tempos: [{ tick: 0, value: 120000 }],
      offsetMs: 0,
      leadInMs: 0,
      beat: false,
      tracks: [proGuitarTrack()],
    },
    ...extra,
  };
}

function makeArtPng() {
  const rgba = new Uint8Array(256 * 256 * 4);
  for (let i = 0; i < 256 * 256; i += 1) {
    rgba[i * 4] = 190;
    rgba[i * 4 + 1] = 70;
    rgba[i * 4 + 2] = 35;
    rgba[i * 4 + 3] = 255;
  }
  return { rgba, bytes: null };
}

async function encodeOggFile({ channels, freqs, seconds, outputPath, rampAtMs = null }) {
  const ogg = await encodeOggFromPcm({ channels, freqs, seconds, outPath: outputPath, rampAtMs });
  return ogg;
}

async function readConAudioAndMetadata(conPath, workDir) {
  const buffer = await fs.readFile(conPath);
  const source = {
    size: buffer.length,
    async read(offset, length) {
      return new Uint8Array(buffer.buffer, buffer.byteOffset + offset, length);
    },
  };
  const stfs = await openStfs(source);
  const dtaBytes = await stfs.readFile("songs/songs.dta");
  const songs = extractRbSongs(dtaBytes);
  const song = songs[0];
  const assets = resolveStfsSongAssets(stfs, song);
  const moggBytes = await stfs.readFile(assets.moggEntry);
  const header = parseMoggHeader(moggBytes);
  const oggPath = path.join(workDir, `extract-${Date.now()}-${Math.random().toString(36).slice(2)}.ogg`);
  await fs.writeFile(oggPath, moggBytes.subarray(header.oggOffset));
  const artBytes = await stfs.readFile(assets.artEntry);
  const artPng = await (await import("../shared/rbTex.js")).decodeXboxTexToPng(artBytes, { swapXbox16: true });
  return { stfs, song, assets, header, moggBytes, oggPath, artPng, dtaBytes };
}

async function readConDtaProps(conPath) {
  const buffer = await fs.readFile(conPath);
  const source = {
    size: buffer.length,
    async read(offset, length) {
      return new Uint8Array(buffer.buffer, buffer.byteOffset + offset, length);
    },
  };
  const stfs = await openStfs(source);
  const root = parseDta(await stfs.readFile("songs/songs.dta"))[0];
  const props = {};
  for (const item of root.items.slice(1)) {
    if (item.type !== "list") continue;
    const key = item.items[0] && (item.items[0].type === "symbol" || item.items[0].type === "string") ? String(item.items[0].value) : "";
    if (key) props[key] = item;
  }
  return props;
}

function propNode(node, key) {
  return node?.items?.find((item) => item.type === "list" && item.items[0] && String(item.items[0].value) === key) || null;
}

function dtaShape(node) {
  if (!node) return null;
  if (node.type !== "list") return node.type;
  return node.items.map(dtaShape);
}

function validateSongsDtaShape(dtaBytes, { channels = 12 } = {}) {
  const parsed = parseDta(dtaBytes);
  same(parsed.length, 1, "exported songs.dta parses to one top-level song");
  const root = parsed[0];
  same(root.items[0].type, "symbol", "songs.dta starts with short-name symbol");
  const props = {};
  for (const item of root.items.slice(1)) {
    if (item.type !== "list") continue;
    const key = item.items[0] && (item.items[0].type === "symbol" || item.items[0].type === "string") ? String(item.items[0].value) : "";
    if (key) props[key] = item;
  }
  const expected = {
    name: ["symbol", "string"],
    artist: ["symbol", "string"],
    master: ["symbol", "number"],
    song_scroll_speed: ["symbol", "number"],
    bank: ["symbol", "string"],
    drum_bank: ["symbol", "symbol"],
    anim_tempo: ["symbol", "number"],
    song_length: ["symbol", "number"],
    preview: ["symbol", "number", "number"],
    genre: ["symbol", "symbol"],
    sub_genre: ["symbol", "symbol"],
    vocal_gender: ["symbol", "symbol"],
    version: ["symbol", "number"],
    format: ["symbol", "number"],
    album_art: ["symbol", "number"],
    year_released: ["symbol", "number"],
    rating: ["symbol", "number"],
    song_id: ["symbol", "number"],
    tuning_offset_cents: ["symbol", "number"],
    guide_pitch_volume: ["symbol", "number"],
    game_origin: ["symbol", "symbol"],
    encoding: ["symbol", "symbol"],
    album_name: ["symbol", "string"],
    album_track_number: ["symbol", "number"],
    author: ["symbol", "string"],
  };
  for (const key of Object.keys(expected)) {
    ok(props[key], `exported songs.dta has ${key}`);
    eq(dtaShape(props[key]), expected[key], `songs.dta ${key} shape matches real CONs`);
  }
  const rank = props.rank;
  same(rank.items.length, 10, "songs.dta rank has nine properties");
  eq(rank.items.slice(1).map(dtaShape), new Array(9).fill(["symbol", "number"]), "songs.dta rank entries are flat (key value) lists");
  ok(rank.items.slice(1).every((item) => item.type === "list" && item.items[0]?.type === "symbol" && item.items[1]?.type === "number"), "songs.dta rank is not double-wrapped");
  const solo = props.solo;
  if (solo) {
    same(solo.items[0].value, "solo", "songs.dta solo key");
    ok(solo.items.slice(1).every((item) => item.type === "list" && item.items.every((part) => part.type === "symbol")), "songs.dta solo lists symbol parts");
  }
  const song = props.song;
  const songKeys = song.items.slice(1).filter((item) => item.type === "list").map((item) => String(item.items[0].value));
  eq(songKeys, ["name", "tracks_count", "tracks", "pans", "vols", "cores", "vocal_parts", "drum_solo", "drum_freestyle", "mute_volume", "mute_volume_vocals", "hopo_threshold"], "songs.dta song keys/order match real CONs");
  eq(dtaShape(propNode(song, "name")), ["symbol", "string"], "songs.dta song.name shape");
  eq(dtaShape(propNode(song, "tracks_count")), ["symbol", new Array(6).fill("number")], "songs.dta tracks_count shape");
  const tracksNode = propNode(song, "tracks");
  same(tracksNode.items[0].value, "tracks", "songs.dta tracks key");
  const trackList = tracksNode.items[1];
  same(trackList.type, "list", "songs.dta tracks value is a list");
  ok(trackList.items.length >= 1 && trackList.items.every((track) => track.type === "list" && track.items[0]?.type === "symbol" && track.items[1]?.type === "list" && track.items[1].items.every((ch) => ch.type === "number")), "songs.dta tracks entries are (instrument (channels...))");
  for (const key of ["pans", "vols", "cores"]) {
    eq(dtaShape(propNode(song, key)), ["symbol", new Array(channels).fill("number")], `songs.dta song.${key} shape`);
  }
  eq(dtaShape(propNode(song, "vocal_parts")), ["symbol", "number"], "songs.dta vocal_parts shape");
  for (const key of ["drum_solo", "drum_freestyle"]) {
    eq(dtaShape(propNode(song, key)), ["symbol", ["symbol", ["symbol", "symbol", "symbol", "symbol", "symbol"]]], `songs.dta ${key} shape`);
  }
  for (const key of ["mute_volume", "mute_volume_vocals", "hopo_threshold"]) {
    eq(dtaShape(propNode(song, key)), ["symbol", "number"], `songs.dta ${key} shape`);
  }
}

function testMissingQueueHelpers() {
  const keysOnly = rbMissingRows({ keys: ["easy", "medium", "hard"] });
  eq(keysOnly.map((row) => [row.part, row.generatable, row.difficulties]), [["keys", false, ["easy", "medium", "hard"]]], "keys rows show missing but not generatable");
  ok(!keysOnly.some((row) => row.generatable), "keys-only has nothing queueable");
  const mixed = rbMissingRows({ guitar: ["hard", "expert", "bogus"], keys: ["easy"] });
  eq(mixed.map((row) => [row.part, row.generatable]), [["guitar", true], ["keys", false]], "mixed missing rows mark only keys non-generatable");
  ok(mixed.some((row) => row.generatable), "mixed missing rows have queueable work");
  eq(mixed[0].difficulties, ["hard", "expert"], "missing rows filter valid difficulties");

  const merged = mergeMissingOverrides(
    { bass: { difficulties: ["hard"] }, guitar: { difficulties: ["easy"] } },
    { guitar: { difficulties: ["hard", "expert"] }, drums: { difficulties: ["medium"] } },
  );
  eq(merged, {
    bass: { difficulties: ["hard"] },
    guitar: { difficulties: ["easy", "hard", "expert"] },
    drums: { difficulties: ["medium"] },
  }, "missing overrides merge without touching other pairs");

  const createRun = (part, difficulty) => ({
    part, difficulty, status: "waiting", separates: false, sep: 0, beats: 0, chart: 0,
    error: "", canUseCpu: false, jobId: "", skipReason: "",
  });
  const runs = [
    { ...createRun("guitar", "easy"), status: "done" },
    { ...createRun("guitar", "medium"), status: "failed", error: "boom" },
    { ...createRun("guitar", "hard"), status: "skipped", skipReason: "no material" },
    { ...createRun("guitar", "expert"), status: "running", jobId: "job-1", chart: 0.5 },
    { ...createRun("bass", "easy"), status: "done" },
    { ...createRun("drums", "hard"), status: "failed", error: "other" },
  ];
  const reset = resetRequestedRuns(runs, { guitar: { difficulties: ["easy", "medium", "hard", "expert"] } }, createRun);
  same(reset, 3, "reset only non-running runs for requested pairs");
  eq(runs.slice(0, 3).map((run) => [run.status, run.error, run.skipReason]), [["waiting", "", ""], ["waiting", "", ""], ["waiting", "", ""]], "done/failed/skipped requested runs become waiting");
  same(runs[3].status, "running", "running requested run untouched");
  same(runs[3].jobId, "job-1", "running run keeps its job");
  same(runs[4].status, "done", "other part run untouched");
  same(runs[5].status, "failed", "other pair run untouched");
  same(runs[5].error, "other", "other pair keeps its error");

  const grouped = rbMissingSongGroups([
    { songId: "a", title: "Song A", artist: "Artist", missing: { guitar: ["hard"], keys: ["easy"] }, parts: { guitar: { filled: { easy: true } }, keys: { filled: { expert: true } } } },
    { songId: "b", title: "Keys Only", artist: "", missing: { keys: ["easy"] }, parts: { keys: { filled: { expert: true } } } },
    { songId: "c", title: "Nothing", artist: "", missing: {}, parts: {} },
  ]);
  same(grouped.songCount, 2, "grouped missing sheet drops complete songs");
  eq(grouped.groups.map((group) => [group.songId, group.queueable, group.hasUnavailable]), [["a", true, true], ["b", false, true]], "grouped rows mark queueable and keys-only songs");
  same(grouped.queueableCount, 1, "grouped queueable count");
  same(grouped.unqueueableCount, 1, "grouped unqueueable count");
  eq(rbFillPlan({ guitar: ["easy", "medium"], keys: ["medium", "hard"] }, {
    guitar: { filled: { expert: true, hard: true } },
    keys: { filled: { easy: true } },
  }).map((group) => [group.part, group.source, group.comparison, group.targets]), [
    ["guitar", "hard", "harder", ["easy", "medium"]],
    ["keys", "easy", "easier", ["medium", "hard"]],
  ], "fill plan groups targets by source difficulty");
  eq(rbFillPlan({ guitar: ["easy", "medium", "hard"] }).map((group) => [group.part, group.source, group.comparison, group.targets]), [
    ["guitar", "expert", "harder", ["easy", "medium", "hard"]],
  ], "fill plan without parts never copies from another requested difficulty");
  const queuePlan = rbMissingQueuePlan([
    { songId: "a", missing: { guitar: ["hard"], keys: ["easy"] } },
    { songId: "b", missing: { keys: ["easy", "hard"] } },
    { songId: "c", missing: { drums: ["medium", "expert"] } },
  ], {
    supportedByPart: (part) => part === "drums"
      ? { available: true, difficulties: ["easy", "medium", "hard"] }
      : { available: true, difficulties: ["easy", "medium", "hard", "expert"] },
  });
  eq(queuePlan.plans.map((plan) => [plan.entry.songId, plan.overrides]), [
    ["a", { guitar: { difficulties: ["hard"] } }],
    ["c", { drums: { difficulties: ["medium"] } }],
  ], "queue plan skips keys-only songs and unsupported difficulties");
  eq(queuePlan.skipped.map((entry) => entry.songId), ["b"], "keys-only entry is skipped, not unavailable");
  eq(queuePlan.unavailable, [], "supported queue parts have no unavailable models");
  eq(rbMissingQueuePlan([{ songId: "a", missing: { guitar: ["hard"] } }], {
    supportedByPart: () => ({ available: false }),
  }).unavailable, ["guitar"], "unavailable model reported for queueing");
}

async function saveProject(context, payload) {
  return libraryStore.saveSong(context, payload);
}

async function testRbMoggExport(root, context) {
  const sourceDir = path.join(root, "mogg-source");
  await fs.mkdir(sourceDir, { recursive: true });
  const freqs = [200, 210, 1200, 1210, 900, 910, 2500, 2510, 3500, 3510, 5500, 5510];
  const oggPath = path.join(sourceDir, "source.ogg");
  const ogg = await encodeOggFromPcm({ channels: 12, freqs, seconds: 6, outPath: oggPath });
  const pages = scanOggPages(ogg);
  const mogg = concat([buildMoggHeader(buildOggMap(pages)), ogg]);
  const layout = planRbExportAudio({ chartedParts: ["guitar", "bass", "drums", "vocals", "keys"], hasKeys: true });
  const dtaText = buildRbSongDta({
    shortName: "synth_src",
    title: "Synth Source",
    artist: "Source Artist",
    album: "Source Album",
    trackNumber: 4,
    year: "2020",
    genre: "Rock",
    charter: "Tester",
    songId: 1700000001,
    songLengthMs: 6000,
    previewStartMs: 1000,
    vocalParts: 2,
    chartedParts: ["guitar", "bass", "drums", "vocals", "keys"],
    hasKeys: true,
    layout,
    ranks: { guitar: 240, bass: 200, drum: 165, vocals: 195, keys: 295, band: 228 },
  });
  const artRgba = makeArtPng().rgba;
  const sourceTex = encodeRgbaToXboxTex(256, 256, artRgba, { mipmaps: 4, swapXbox16: true });
  const midiBytes = fileBytes([new Track("")], 480);
  const sourceCon = await buildStfs({
    files: [
      { path: "songs/songs.dta", data: bytes(dtaText) },
      { path: "songs/synth_src/synth_src.mid", data: midiBytes },
      { path: "songs/synth_src/synth_src.mogg", data: mogg },
      { path: "songs/synth_src/gen/synth_src_keep.png_xbox", data: sourceTex },
    ],
    metadata: { displayName: "Source Artist - Synth Source" },
  });
  const sourceConPath = path.join(sourceDir, "synth_src_rb3con");
  await fs.writeFile(sourceConPath, sourceCon);
  const sourceExtractDir = path.join(sourceDir, "extract");
  await fs.mkdir(sourceExtractDir);
  const extracted = await rbImport.extractRbSong(sourceConPath, 0, { tempDir: sourceExtractDir });
  ok(extracted.stemMap, "source CON extracts a real stem map");
  eq(Object.keys(extracted.stemMap.stems).sort(), ["backing", "bass", "drums", "guitar", "keys", "vocals"], "source CON keeps full-band stems");
  same(extracted.stemMap.channelCount, 12, "source CON keeps 12 channels");

  const chartText = fullChart({ offset: 0, parts: ["guitar", "bass", "drums", "keys"] });
  const vocals = vocalsFixture({ harmonies: ["harm2", "harm3"] });
  const record = makeRecord({
    id: "rb_mogg_project",
    title: "Synth Export",
    artist: "Export Artist",
    chartText,
    vocals,
    durationSec: 6,
    extraMeta: { albumTrack: 5 },
  });
  record.assets = { stems: { origin: "rb-mogg", source: "source.ogg", map: extracted.stemMap } };
  const saved = await saveProject(context, {
    record,
    assets: {
      audio: { name: "song.flac", mime: "audio/flac", data: new Uint8Array(await fs.readFile(extracted.audio.path)) },
      albumArt: { name: "album.png", mime: "image/png", data: extracted.artPngBytes },
      background: null,
      stemSources: [{
        key: "source", index: 0, name: "source.ogg",
        asset: { name: "source.ogg", mime: "audio/ogg", data: new Uint8Array(await fs.readFile(extracted.stemSource.path)) },
      }],
    },
  });
  ok(saved.assets.stems, "rb-mogg project saved stems");
  const dest = path.join(root, "rb_mogg_export_rb3con");
  const greenRgba = new Uint8Array(256 * 256 * 4);
  for (let i = 0; i < 256 * 256; i += 1) {
    greenRgba[i * 4] = 30;
    greenRgba[i * 4 + 1] = 215;
    greenRgba[i * 4 + 2] = 60;
    greenRgba[i * 4 + 3] = 255;
  }
  const wrongNameArt = await encodeRgbaToPng(256, 256, greenRgba);
  // A PNG named album.jpg is ignored like the folder export; saved art stays.
  const result = await rbExport.exportSongToRb3Con(context, record.id, dest, {
    versionId: "imported",
    albumArt: { name: "album.jpg", data: wrongNameArt },
  });
  same(result.format, "rb3-con", "export result format");
  ok(result.path === dest, "export result path");
  ok(result.size > 100000, "exported CON has content");
  ok(result.totalLeadInMs >= 2500, "exported MIDI/audio lead-in at least 2.45s");
  ok((await fs.stat(dest)).isFile(), "extensionless CON written");

  const work = path.join(root, "mogg-inspect");
  await fs.mkdir(work);
  const con = await readConAudioAndMetadata(dest, work);
  same(con.header.version, 0x0a, "exported MOGG is 0x0A");
  same(con.header.encrypted, false, "exported MOGG is unencrypted");
  same(con.header.channels, 12, "exported MOGG has 12 channels");
  same(con.header.sampleRate, 44100, "exported MOGG is 44.1 kHz");
  ok(con.artPng && con.artPng[0] === 0x89, "exported art is PNG");
  const decodedArt = await decodePngRgba(con.artPng);
  same(decodedArt.width, 256, "exported art width 256");
  same(decodedArt.height, 256, "exported art height 256");
  let artAvg = [0, 0, 0];
  for (let i = 0; i < 256 * 256; i += 1) {
    artAvg[0] += decodedArt.rgba[i * 4];
    artAvg[1] += decodedArt.rgba[i * 4 + 1];
    artAvg[2] += decodedArt.rgba[i * 4 + 2];
  }
  artAvg = artAvg.map((value) => value / (256 * 256));
  ok(Math.abs(artAvg[0] - 190) < 12 && Math.abs(artAvg[1] - 70) < 12 && Math.abs(artAvg[2] - 35) < 12, "exported art keeps source color");
  validateSongsDtaShape(con.dtaBytes, { channels: 12 });
  // Exported lipsync parses as a real animated 3-part Milo archive.
  const milo = parseRbMilo(await con.stfs.readFile(con.assets.miloEntry));
  same(milo.blockCount, 3, "exported lipsync has three blocks");
  eq(milo.objectDir.entries.map((entry) => entry.name), ["part2.lipsync", "part3.lipsync", "song.lipsync"], "exported lipsync entries sorted alphabetically");
  ok(milo.parts.every((part) => part.visemes.every((viseme) => ALL_RB3_VISEMES.includes(viseme))), "exported lipsync uses RB3 viseme names");
  ok(milo.parts.every((part) => part.visemes.includes("Blink")), "exported lipsync parts blink");
  for (const part of milo.parts) {
    ok(part.visemes.some((name) => name.endsWith("_hi")), `${part.name} animates mouth shapes`);
    for (const frame of part.frames) {
      const hi = frame.filter(([name]) => name.endsWith("_hi")).map(([name, weight]) => [name.slice(0, -3), weight]);
      const lo = frame.filter(([name]) => name.endsWith("_lo")).map(([name, weight]) => [name.slice(0, -3), weight]);
      eq(hi, lo, `${part.name} mouth _hi and _lo weights match`);
    }
  }

  const decoded = decodePcmChannels(con.oggPath, 12);
  const skipFrames = Math.round((result.totalLeadInMs / 1000) * RATE) + 2000;
  const windowFrames = Math.min(8192, decoded.frames - skipFrames);
  const candidates = freqs;
  for (let ch = 0; ch < 12; ch += 1) {
    const dominant = dominantAt(decoded.samples, 12, ch, skipFrames, windowFrames, candidates);
    same(dominant.freq, freqs[ch], `rb-mogg export channel ${ch} keeps its frequency`);
    ok(dominant.magnitude > 0.12, `rb-mogg export channel ${ch} keeps its level (${dominant.magnitude.toFixed(3)})`);
  }
  ok(magnitudeAt(decoded.samples, 12, 5, skipFrames, windowFrames, 910) > 0.12, "channel 5 (old LFE position) is not filtered");

  // Re-import through rbImport and verify metadata, stems, chart and vocals.
  const reextract = path.join(root, "mogg-reextract");
  await fs.mkdir(reextract);
  const reimported = await rbImport.extractRbSong(dest, 0, { tempDir: reextract });
  same(reimported.dtaSong.name, "Synth Export", "reimported songs.dta title");
  same(reimported.dtaSong.artist, "Export Artist", "reimported songs.dta artist");
  same(reimported.dtaSong.album, "Test Album", "reimported songs.dta album");
  same(reimported.dtaSong.trackNumber, 5, "reimported album track from meta.albumTrack");
  same(reimported.dtaSong.previewStartMs, 1000, "reimported preview start from meta.previewStartMs");
  same(reimported.dtaSong.vocalParts, 3, "reimported vocal_parts 3");
  same(reimported.dtaSong.genre, "classicrock", "reimported genre token");
  same(reimported.dtaSong.ranks.guitar, 240, "reimported rank from meta.partTiers");
  same(reimported.dtaSong.ranks.keys, 355, "reimported keys rank from meta.partTiers");
  same(reimported.dtaSong.ranks.real_guitar, 240, "kept Pro guitar keeps a rank");
  same(reimported.dtaSong.ranks.real_bass, 0, "absent Pro bass rank is 0");
  same(reimported.dtaSong.ranks.real_keys, 0, "absent Pro keys rank is 0");
  eq(reimported.dtaSong.tracks.vocals, [6, 7], "reimported tracks vocals pair");
  eq(reimported.dtaSong.tracks.keys, [8, 9], "reimported tracks keys pair");
  eq(reimported.dtaSong.pans, new Array(12).fill(0).flatMap((_, i) => [i % 2 === 0 ? -1 : 1]), "reimported pans");
  eq(reimported.dtaSong.vols, new Array(12).fill(0), "reimported vols");
  eq(reimported.dtaSong.cores, new Array(12).fill(-1), "reimported cores");
  ok(reimported.stemMap, "exported CON reimports with a stem map");
  same(reimported.stemMap.channelCount, 12, "reimported stemMap channel count");
  ok(Number(reimported.stemMap.gain) > 0 && Number(reimported.stemMap.gain) <= 1, "reimported stemMap gain is valid");
  eq(reimported.stemMap.stems.drums.channels, [0, 1], "reimported drums channels");
  eq(reimported.stemMap.stems.guitar.channels, [4, 5], "reimported guitar channels");
  eq(reimported.stemMap.stems.keys.channels, [8, 9], "reimported keys channels");
  eq(reimported.stemMap.stems.backing.channels, [10, 11], "reimported backing channels");
  const reMidi = parseMidi(reimported.midiBytes);
  same(reMidi.division, 480, "reimported MIDI division 480");
  const reNames = reMidi.tracks.map((track) => track.name.trim().toUpperCase());
  ok(reNames.includes("PART REAL_GUITAR"), "reimported MIDI keeps kept Pro guitar");
  ok(reNames.includes("PART VOCALS") && reNames.includes("HARM1") && reNames.includes("HARM2") && reNames.includes("HARM3"), "reimported MIDI keeps vocals and harmonies");
  const converted = midiToChart(reimported.midiBytes, { ini: { hopo_frequency: 170 } });
  for (const section of ["EasySingle", "MediumSingle", "HardSingle", "ExpertSingle", "EasyDoubleBass", "ExpertDoubleBass", "EasyKeyboard", "ExpertKeyboard", "EasyDrums", "ExpertDrums"]) {
    ok(converted.chartText.includes(`[${section}]`), `reimported MIDI chart has ${section}`);
  }
  const readVocals = readMidiVocals(reimported.midiBytes);
  ok(readVocals && readVocals.lines.length === 3, "reimported MIDI reads three vocal lines");
  same(readVocals.lines[0].id, "lead", "reimported lead vocals");
  ok(readVocals.lines[0].notes.some((note) => /Talk#/.test(String(note[3]))), "reimported talky vocal");
  ok(result.shortName.length <= 26, "export short name <=26");
}

async function testFolderStemsExport(root, context) {
  const freqs = { drums: [100, 150], bass: [1200], guitar: [900], vocals: [2500], backing: [5500] };
  const makeStem = (freq) => pcmWavStereo({ freq, seconds: 6, amp: 0.2 });
  const drum1 = makeStem(100);
  const drum2 = makeStem(150);
  const bass = makeStem(1200);
  const guitar = makeStem(900);
  const vocals = makeStem(2500);
  const backing = makeStem(5500);
  const chartText = fullChart({ offset: 0, parts: ["guitar", "bass", "drums"] });
  const vocalData = vocalsFixture({ harmonies: ["harm2"] });
  const record = makeRecord({
    id: "rb_folder_project",
    title: "Folder Export",
    artist: "Folder Artist",
    chartText,
    vocals: vocalData,
    durationSec: 6,
  });
  record.assets = {
    stems: {
      origin: "folder-import",
      stems: {
        drums: [{ name: "drums_1.wav" }, { name: "drums_2.wav" }],
        bass: [{ name: "bass.wav" }],
        guitar: [{ name: "guitar.wav" }],
        vocals: [{ name: "vocals.wav" }],
        backing: [{ name: "backing.wav" }],
      },
    },
  };
  const saved = await saveProject(context, {
    record,
    assets: {
      audio: { name: "backing.wav", mime: "audio/wav", data: backing },
      albumArt: null,
      background: null,
      stemSources: [
        { key: "drums", index: 0, name: "drums_1.wav", asset: { name: "drums_1.wav", mime: "audio/wav", data: drum1 } },
        { key: "drums", index: 1, name: "drums_2.wav", asset: { name: "drums_2.wav", mime: "audio/wav", data: drum2 } },
        { key: "bass", index: 0, name: "bass.wav", asset: { name: "bass.wav", mime: "audio/wav", data: bass } },
        { key: "guitar", index: 0, name: "guitar.wav", asset: { name: "guitar.wav", mime: "audio/wav", data: guitar } },
        { key: "vocals", index: 0, name: "vocals.wav", asset: { name: "vocals.wav", mime: "audio/wav", data: vocals } },
        { key: "backing", index: 0, name: "backing.wav", asset: { name: "backing.wav", mime: "audio/wav", data: backing } },
      ],
    },
  });
  ok(saved.assets.stems, "folder-import project saved stems");
  const dest = path.join(root, "rb_folder_export_rb3con");
  const folderPng = await (await import("../shared/rbTex.js")).encodeRgbaToPng(256, 256, makeArtPng().rgba);
  const result = await rbExport.exportSongToRb3Con(context, record.id, dest, { versionId: "imported", albumArt: { name: "album.png", data: folderPng } });
  const work = path.join(root, "folder-inspect");
  await fs.mkdir(work);
  const con = await readConAudioAndMetadata(dest, work);
  same(con.header.channels, 10, "folder-import export has 10 channels (no keys)");
  same(con.header.version, 0x0a, "folder-import MOGG 0x0A");
  const decoded = decodePcmChannels(con.oggPath, 10);
  const skip = Math.round((result.totalLeadInMs / 1000) * RATE) + 2000;
  const frames = Math.min(8192, decoded.frames - skip);
  const allCandidates = [100, 150, 900, 1200, 2500, 5500];
  for (const ch of [2, 3]) same(dominantAt(decoded.samples, 10, ch, skip, frames, allCandidates).freq, 1200, `folder bass channel ${ch}`);
  for (const ch of [4, 5]) same(dominantAt(decoded.samples, 10, ch, skip, frames, allCandidates).freq, 900, `folder guitar channel ${ch}`);
  for (const ch of [6, 7]) same(dominantAt(decoded.samples, 10, ch, skip, frames, allCandidates).freq, 2500, `folder vocals channel ${ch}`);
  for (const ch of [8, 9]) same(dominantAt(decoded.samples, 10, ch, skip, frames, allCandidates).freq, 5500, `folder backing channel ${ch}`);
  for (const ch of [0, 1]) {
    const low1 = magnitudeAt(decoded.samples, 10, ch, skip, frames, 100);
    const low2 = magnitudeAt(decoded.samples, 10, ch, skip, frames, 150);
    ok(low1 > 0.08 && low2 > 0.08, `folder drums split stems sum on channel ${ch}`);
  }
  const reextract = path.join(root, "folder-reextract");
  await fs.mkdir(reextract);
  const reimported = await rbImport.extractRbSong(dest, 0, { tempDir: reextract });
  same(reimported.dtaSong.name, "Folder Export", "folder reimport title");
  eq(reimported.dtaSong.tracks.drum, [0, 1], "folder reimport drum tracks");
  eq(reimported.dtaSong.tracks.bass, [2, 3], "folder reimport bass tracks");
  eq(reimported.dtaSong.tracks.guitar, [4, 5], "folder reimport guitar tracks");
  eq(reimported.dtaSong.tracks.vocals, [6, 7], "folder reimport vocals tracks");
  eq(reimported.dtaSong.tracks.keys, [], "folder reimport no keys");
  ok(reimported.stemMap, "folder export reimports stems");
  eq(reimported.stemMap.stems.drums.channels, [0, 1], "folder reimport drums map");
  eq(reimported.stemMap.stems.bass.channels, [2, 3], "folder reimport bass map");
  eq(reimported.stemMap.stems.guitar.channels, [4, 5], "folder reimport guitar map");
  eq(reimported.stemMap.stems.vocals.channels, [6, 7], "folder reimport vocals map");
  eq(reimported.stemMap.stems.backing.channels, [8, 9], "folder reimport backing map");
}

async function testSeparatedStemsExport(root, context) {
  const chartText = fullChart({ offset: 0, parts: ["guitar", "drums"] });
  const audioPath = path.join(root, "sep-mix.wav");
  const frames = 6 * RATE;
  const wav = Buffer.alloc(44 + frames * 4);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + frames * 4, 4);
  wav.write("WAVE", 8);
  wav.write("fmt ", 12);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(2, 22);
  wav.writeUInt32LE(RATE, 24);
  wav.writeUInt32LE(RATE * 4, 28);
  wav.writeUInt16LE(4, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(frames * 4, 40);
  for (let frame = 0; frame < frames; frame += 1) {
    const low = 0.32 * Math.sin((2 * Math.PI * 100 * frame) / RATE);
    const high = 0.32 * Math.sin((2 * Math.PI * 8000 * frame) / RATE);
    const value = low + high;
    wav.writeInt16LE(Math.round(value * 32767), 44 + frame * 4);
    wav.writeInt16LE(Math.round(value * 32767), 44 + frame * 4 + 2);
  }
  await fs.writeFile(audioPath, wav);
  const nMels = 80;
  const nFrames = 300;
  const freqsMel = melFrequencies(nMels, RATE / 2);
  const makeMel = (kind) => {
    const mel = new Float32Array(nMels * nFrames);
    for (let m = 0; m < nMels; m += 1) {
      const isLow = freqsMel[m] < 1500;
      for (let t = 0; t < nFrames; t += 1) {
        if (kind === "drums") mel[m * nFrames + t] = isLow ? 0 : -60;
        else if (kind === "guitar") mel[m * nFrames + t] = !isLow ? 0 : -60;
        else mel[m * nFrames + t] = -3;
      }
    }
    return { mel, nMels, nFrames };
  };
  const tables = roundMelTables(
    { drums: makeMel("drums"), guitar: makeMel("guitar"), backing: makeMel("backing") },
    { recipe: "transcriber-mel-80", channels: ["drums", "guitar", "backing"], samples: frames / 2 }
  );
  const tablesDir = path.join(context.cacheFolder, "engine", "features", "test", "stems", "audio_sep");
  await fs.mkdir(tablesDir, { recursive: true });
  const tablesPath = path.join(tablesDir, MEL_TABLES_FILE);
  await fs.writeFile(tablesPath, await encodeMelTables(tables));
  const record = makeRecord({
    id: "rb_sep_project",
    title: "Separated Export",
    artist: "Sep Artist",
    chartText,
    durationSec: 6,
  });
  record.sourceArtifacts = {
    demucs: {
      activeId: "demucs_default",
      activeBySourceVariant: { "lead-in:0": "demucs_default" },
      items: [{
        id: "demucs_default",
        engineId: "demucs_default",
        name: "Test separation",
        status: "ready",
        sourceVariantKey: "lead-in:0",
        sourceTransform: { key: "lead-in:0", leadInSilenceMs: 0 },
        stems: {},
        stemSets: { htdemucs: { melTables: { path: tablesPath } } },
        cache: { workspace: path.dirname(tablesDir) },
      }],
    },
  };
  const saved = await saveProject(context, {
    record,
    assets: {
      audio: { name: "sep-mix.wav", mime: "audio/wav", data: new Uint8Array(await fs.readFile(audioPath)) },
      albumArt: null,
      background: null,
    },
  });
  ok(saved.assets.audio, "separated project saved audio");
  const dest = path.join(root, "rb_sep_export_rb3con");
  const png = (await import("../shared/rbTex.js")).encodeRgbaToPng(256, 256, makeArtPng().rgba);
  const result = await rbExport.exportSongToRb3Con(context, record.id, dest, { versionId: "imported", albumArt: { name: "album.png", data: await png } });
  const work = path.join(root, "sep-inspect");
  await fs.mkdir(work);
  const con = await readConAudioAndMetadata(dest, work);
  same(con.header.channels, 10, "separated export has 10 channels");
  same(con.header.version, 0x0a, "separated MOGG 0x0A");
  const decoded = decodePcmChannels(con.oggPath, 10);
  const skip = Math.round((result.totalLeadInMs / 1000) * RATE) + 4000;
  const windowFrames = Math.min(8192, decoded.frames - skip);
  const drumsMag = magnitudeAt(decoded.samples, 10, 0, skip, windowFrames, 100);
  const guitarMag = magnitudeAt(decoded.samples, 10, 4, skip, windowFrames, 8000);
  const drumsHigh = magnitudeAt(decoded.samples, 10, 0, skip, windowFrames, 8000);
  const guitarLow = magnitudeAt(decoded.samples, 10, 4, skip, windowFrames, 100);
  ok(drumsMag > 0.1, `separated drums stem lands in drums channels (${drumsMag.toFixed(3)})`);
  ok(guitarMag > 0.1, `separated guitar stem lands in guitar channels (${guitarMag.toFixed(3)})`);
  ok(drumsMag > drumsHigh * 2, "drums stem keeps low band over high");
  ok(guitarMag > guitarLow * 2, "guitar stem keeps high band over low");
  const backingLow = magnitudeAt(decoded.samples, 10, 8, skip, windowFrames, 100);
  const backingHigh = magnitudeAt(decoded.samples, 10, 8, skip, windowFrames, 8000);
  ok(backingLow > 0.01 || backingHigh > 0.01, "separated backing holds the remainder");
  ok(magnitudeAt(decoded.samples, 10, 2, skip, windowFrames, 100) < 0.01 && magnitudeAt(decoded.samples, 10, 2, skip, windowFrames, 8000) < 0.01, "bass channels stay silent for uncharted bass");
  const reextract = path.join(root, "sep-reextract");
  await fs.mkdir(reextract);
  const reimported = await rbImport.extractRbSong(dest, 0, { tempDir: reextract });
  same(reimported.dtaSong.name, "Separated Export", "separated reimport title");
  ok(reimported.stemMap, "separated export reimports stems");
  eq(reimported.stemMap.stems.drums.channels, [0, 1], "separated reimport drums channels");
  eq(reimported.stemMap.stems.guitar.channels, [4, 5], "separated reimport guitar channels");
}

async function testBackingOnlyExport(root, context) {
  const chartText = fullChart({ offset: 0, parts: ["guitar", "bass", "drums"] });
  const mix = pcmWavStereo({ freq: 440, seconds: 6, amp: 0.3 });
  const record = makeRecord({ id: "rb_backing_project", title: "Backing Export", artist: "Backing Artist", chartText, durationSec: 6 });
  const saved = await saveProject(context, {
    record,
    assets: { audio: { name: "song.wav", mime: "audio/wav", data: mix }, albumArt: null, background: null },
  });
  ok(saved.assets.audio, "backing project saved audio");
  const dest = path.join(root, "rb_backing_export_rb3con");
  const png = await (await import("../shared/rbTex.js")).encodeRgbaToPng(256, 256, makeArtPng().rgba);
  const result = await rbExport.exportSongToRb3Con(context, record.id, dest, { versionId: "imported", albumArt: { name: "album.png", data: png } });
  const work = path.join(root, "backing-inspect");
  await fs.mkdir(work);
  const con = await readConAudioAndMetadata(dest, work);
  same(con.header.channels, 10, "backing-only export has 10 channels");
  const decoded = decodePcmChannels(con.oggPath, 10);
  const skip = Math.round((result.totalLeadInMs / 1000) * RATE) + 2000;
  const frames = Math.min(8192, decoded.frames - skip);
  for (let ch = 0; ch < 8; ch += 1) {
    same(rmsAt(decoded.samples, 10, ch, skip, frames) < 0.002, true, `backing-only silent instrument channel ${ch}`);
  }
  const backing = dominantAt(decoded.samples, 10, 8, skip, frames, [440]);
  same(backing.freq, 440, "backing-only full mix lands in backing channel");
  ok(backing.magnitude > 0.12, "backing-only full mix keeps level");
  same(dominantAt(decoded.samples, 10, 9, skip, frames, [440]).freq, 440, "backing right channel");
  eq(con.song.tracks, { drum: [0, 1], bass: [2, 3], guitar: [4, 5], vocals: [], keys: [] }, "backing-only songs.dta maps charted tracks");
  const reextract = path.join(root, "backing-reextract");
  await fs.mkdir(reextract);
  const reimported = await rbImport.extractRbSong(dest, 0, { tempDir: reextract });
  same(reimported.dtaSong.name, "Backing Export", "backing reimport title");
  ok(!reimported.stemMap, "silent stems are dropped on reimport");
  const reDecoded = decodePcmChannels(reimported.audio.path, 2);
  ok(reDecoded.frames > 0, "backing reimport full mix decodes");
  same(dominantAt(reDecoded.samples, 2, 0, Math.round((result.totalLeadInMs / 1000) * RATE) + 2000, 8192, [440]).freq, 440, "reimport full mix has the backing tone");
}

async function testSyncOffsetExport(root, context) {
  const chartText = fullChart({ offset: 0.5, parts: ["guitar"], resolution: 480, firstTick: 96 });
  const mix = pcmWavStereo({ freq: 440, seconds: 6, amp: 0.3, startMs: 600 });
  const record = makeRecord({ id: "rb_sync_project", title: "Sync Export", artist: "Sync Artist", chartText, durationSec: 6 });
  const saved = await saveProject(context, {
    record,
    assets: { audio: { name: "sync.wav", mime: "audio/wav", data: mix }, albumArt: null, background: null },
  });
  const dest = path.join(root, "rb_sync_export_rb3con");
  const png = await (await import("../shared/rbTex.js")).encodeRgbaToPng(256, 256, makeArtPng().rgba);
  const result = await rbExport.exportSongToRb3Con(context, record.id, dest, { versionId: "imported", albumArt: { name: "album.png", data: png } });
  const work = path.join(root, "sync-inspect");
  await fs.mkdir(work);
  const con = await readConAudioAndMetadata(dest, work);
  const decoded = decodePcmChannels(con.oggPath, 10);
  const audioOnsetMs = firstAudibleMs(decoded.samples, 10, 8, 0.03);
  const reextract = path.join(root, "sync-reextract");
  await fs.mkdir(reextract);
  const reimported = await rbImport.extractRbSong(dest, 0, { tempDir: reextract });
  const midi = parseMidi(reimported.midiBytes);
  const converted = midiToChart(reimported.midiBytes, { ini: { hopo_frequency: 170 } });
  const timing = (await import("../shared/partTracks.js")).chartTiming(converted.chartText);
  const guitar = midi.tracks.find((track) => track.name.trim().toUpperCase() === "PART GUITAR");
  const firstOn = guitar.events.find((event) => event.kind === "on" && event.key >= 60 && event.key <= 100);
  const noteMs = (await import("../shared/partTracks.js")).tickToMs(timing, firstOn.tick) + timing.offsetMs;
  ok(noteMs >= 2450, `Export sync MIDI first note >= 2450ms (${noteMs.toFixed(1)})`);
  ok(Math.abs(noteMs - audioOnsetMs) <= 15, `WAV/mix note onset aligns with MIDI note (${audioOnsetMs.toFixed(1)} vs ${noteMs.toFixed(1)})`);
  ok(result.totalLeadInMs >= 2000, "sync export total lead-in includes padding");
  eq(con.song.tracks.guitar, [4, 5], "sync songs.dta guitar mapping");
}



async function testRbFillMissingExport(root, context) {
  const partialChart = [
    "[Song]", "{", '  Name = "Partial Export"', '  Artist = "Artist"', "  Offset = 0", "  Resolution = 192", "}",
    "[SyncTrack]", "{", "  0 = B 120000", "  0 = TS 4 2", "}",
    "[Events]", "{", "}",
    "[ExpertSingle]", "{", "  0 = N 2 0", "  192 = N 3 0", "}",
    "[ExpertDrums]", "{", "  0 = N 0 0", "  192 = N 1 0", "}",
    "[ExpertKeyboard]", "{", "  0 = N 0 0", "  192 = N 1 0", "}",
  ].join("\n") + "\n";
  const record = makeRecord({
    id: "rb_partial_fill", title: "Partial Fill", artist: "Fill Artist", chartText: partialChart, durationSec: 6,
    extraMeta: { album: "Fill Album", previewStartMs: 1000, albumTrack: 1, partTiers: {} },
    extra: { otherTracks: null },
  });
  await libraryStore.saveSong(context, {
    record,
    assets: { audio: { name: "song.wav", mime: "audio/wav", data: pcmWavStereo({ freq: 440, seconds: 6, amp: 0.2 }) }, albumArt: null, background: null },
  });
  const dest = path.join(root, "partial_fill_rb3con");
  await assert.rejects(
    () => rbExport.exportSongToRb3Con(context, "rb_partial_fill", dest),
    (err) => err.code === "RB_MISSING_DIFFICULTIES",
    "incomplete chart refuses export without fill option"
  );
  const result = await rbExport.exportSongToRb3Con(context, "rb_partial_fill", dest, { fillMissing: true });
  same(result.filled.length, 9, "fill exports all nine missing difficulties as copies");
  eq(result.filled.map((item) => item.source), new Array(9).fill("expert"), "all filled difficulties copied from Expert");
  const readDir = path.join(root, "partial_fill_inspect");
  await fs.mkdir(readDir);
  const re = await rbImport.extractRbSong(dest, 0, { tempDir: readDir });
  const chart = midiToChart(re.midiBytes, { ini: { hopo_frequency: 170 } });
  for (const section of ["EasySingle", "MediumSingle", "HardSingle", "EasyDrums", "MediumDrums", "HardDrums", "EasyKeyboard", "MediumKeyboard", "HardKeyboard"]) {
    ok(chart.chartText.includes(`[${section}]`), `filled export contains ${section}`);
  }
  eq(re.dtaSong.tracks.keys, [8, 9], "filled keys export has keys channels");
  const original = await libraryStore.getSong(context, "rb_partial_fill");
  same(original.chart.text, partialChart, "fill copies live only in the exported file, never the project");
  // Fill works through the multi-song pack exporter too.
  const packDest = path.join(root, "partial_fill_pack_rb3con");
  const pack = await rbExport.exportSongsToRb3Pack(context, [
    { songId: "rb_partial_fill", versionId: "imported" },
    { songId: "pack_dup_a", versionId: "imported" },
  ], packDest, { fillMissing: true, displayName: "Fill Pack" });
  same(pack.exported.length, 2, "fill pack exports both songs");
  same(pack.exported[0].filled.length, 9, "fill pack reports filled difficulty count");
  same(pack.exported[1].filled.length, 0, "complete song reports no filled difficulties in pack");
}

async function testRbLipsyncOverrunExport(root, context) {
  const chartText = fullChart({ parts: ["guitar"] });
  const longVocals = {
    resolution: 192,
    lines: [{ id: "lead", notes: [[0, 3840, 60, "Hello"]], phrases: [[0, 3840]], star: [], percussion: [] }],
  };
  const record = makeRecord({
    id: "rb_long_vocal",
    title: "Long Vocal",
    artist: "Export Artist",
    chartText,
    vocals: longVocals,
    durationSec: 6,
    extra: { otherTracks: null },
  });
  await libraryStore.saveSong(context, {
    record,
    assets: {
      audio: { name: "song.wav", mime: "audio/wav", data: pcmWavStereo({ freq: 440, seconds: 6, amp: 0.2 }) },
      albumArt: null,
      background: null,
    },
  });
  const dest = path.join(root, "long_vocal_rb3con");
  const result = await rbExport.exportSongToRb3Con(context, record.id, dest);
  ok(result.endMs > 6000, "vocal note extends past the audio");
  const buffer = await fs.readFile(dest);
  const stfs = await openStfs({
    size: buffer.length,
    async read(offset, length) { return new Uint8Array(buffer.buffer, buffer.byteOffset + offset, length); },
  });
  const dtaSong = extractRbSongs(await stfs.readFile("songs/songs.dta"))[0];
  const miloEntry = stfs.files.find((file) => /\.milo_xbox$/i.test(file.path));
  const milo = parseRbMilo(await stfs.readFile(miloEntry));
  const songPart = milo.parts.find((part) => part.name === "song.lipsync");
  ok(songPart && songPart.frameCount >= Math.ceil((result.endMs / 1000) * 30), "lipsync covers the vocal note past audio");
  same(songPart.frameCount, Math.ceil((dtaSong.songLengthMs / 1000) * 30), "lipsync frame span matches songs.dta song_length");
  ok(songPart.visemes.some((name) => name.endsWith("_hi")), "overrun lipsync still animates");
}

async function testRbPackExport(root, context) {
  const packRoot = path.join(root, "pack");
  await fs.mkdir(packRoot, { recursive: true });
  const dupChart = fullChart({ offset: 0, parts: ["guitar", "drums"] });
  const secondChart = fullChart({ offset: 0.5, parts: ["guitar", "drums"] });
  const pair = [
    ["pack_dup_a", dupChart, "same song", "Same Artist"],
    ["pack_dup_b", secondChart, "Same Song", "Same Artist"],
  ];
  for (const [id, chartText, title, artist] of pair) {
    const record = makeRecord({
      id, title, artist, chartText, durationSec: 6,
      extraMeta: { album: "Pack Album", previewStartMs: 1000, albumTrack: 2, partTiers: { diff_guitar: 0, diff_drums: 0 } },
      extra: { otherTracks: null },
    });
    await libraryStore.saveSong(context, {
      record,
      assets: {
        audio: { name: "song.wav", mime: "audio/wav", data: pcmWavStereo({ freq: id.endsWith("a") ? 440 : 660, seconds: 6, amp: 0.2 }) },
        albumArt: null,
        background: null,
      },
    });
  }
  const missingRecord = makeRecord({
    id: "pack_missing_audio", title: "Broken Song", artist: "No Audio", chartText: dupChart, durationSec: 6,
    extraMeta: {}, extra: { otherTracks: null },
  });
  await libraryStore.saveSong(context, { record: missingRecord, assets: { albumArt: null, background: null } });
  const items = [
    { songId: "rb_mogg_project", versionId: "imported" },
    { songId: "pack_dup_a", versionId: "imported" },
    { songId: "pack_dup_b", versionId: "imported" },
  ];
  const packDest = path.join(packRoot, "weekend_setlist_rb3con");
  const progress = [];
  const result = await rbExport.exportSongsToRb3Pack(context, items, packDest, {
    displayName: "Weekend Setlist",
    onProgress: (event) => progress.push(event),
  });
  same(result.format, "rb3-pack", "pack export format");
  same(result.path, packDest, "pack export path");
  same(result.exported.length, 3, "pack exports three songs");
  same(result.failed.length, 0, "pack has no failed songs");
  ok(result.size > 100000, "pack has content");
  ok(new Set(result.exported.map((song) => song.shortName)).size === 3, "pack short names are unique");
  same(result.exported[1].shortName, "same_song", "first duplicate keeps base short name");
  same(result.exported[2].shortName, "same_song_2", "second duplicate gets _2 short name");
  ok(progress.some((event) => event.phase === "preparing" && event.total === 3), "pack emits preparing progress");
  ok(progress.some((event) => event.phase === "packing"), "pack emits packing progress");
  ok(progress.filter((event) => event.phase === "packing").every((event) => event.done <= event.total), "packing progress within total");
  ok((await fs.stat(packDest)).isFile(), "pack CON written");
  eq((await fs.readdir(packRoot)).filter((name) => name.includes(".tmp-") || name.includes(".autochart-rb3-pack-")), [], "pack leaves no temp files");

  const inspected = await rbImport.inspectRbContainer(packDest);
  same(inspected.kind, "stfs", "pack is STFS");
  same(inspected.title, "Weekend Setlist", "pack display name");
  same(inspected.songs.length, 3, "pack lists three songs");
  eq(inspected.songs.map((song) => song.title), ["Synth Export", "same song", "Same Song"], "pack songs metadata order");
  eq(inspected.songs.map((song) => song.shortName), result.exported.map((song) => song.shortName), "pack songs short names match result");

  const reextract = path.join(packRoot, "pack-reextract");
  await fs.mkdir(reextract);
  const reimported = [];
  for (let index = 0; index < 3; index += 1) {
    const dir = path.join(reextract, `song-${index}`);
    await fs.mkdir(dir);
    const re = await rbImport.extractRbSong(packDest, index, { tempDir: dir });
    reimported.push(re);
    const midi = parseMidi(re.midiBytes);
    same(midi.division, 480, `pack song ${index} MIDI parsed`);
    ok(re.audio?.path, `pack song ${index} audio extracted`);
    ok((await fs.stat(re.audio.path)).size > 1000, `pack song ${index} audio has bytes`);
    if (re.stemMap) ok(re.stemMap.channelCount >= 10, `pack song ${index} stem map readable`);
  }
  eq(reimported.map((re) => re.dtaSong.shortName), result.exported.map((song) => song.shortName), "reimported short names");
  same(reimported[0].dtaSong.name, "Synth Export", "pack first song title");
  same(reimported[0].dtaSong.vocalParts, 3, "pack first song keeps vocal parts");
  eq(reimported[0].dtaSong.tracks.keys, [8, 9], "pack first song keeps keys track");
  ok(reimported[0].stemMap && reimported[0].stemMap.channelCount === 12, "pack first song keeps 12ch stems");
  const packBytes = await fs.readFile(packDest);
  const packStfs = await openStfs({ size: packBytes.length, async read(o, l) { return new Uint8Array(packBytes.buffer, packBytes.byteOffset + o, l); } });
  const firstShort = result.exported[0].shortName;
  const miloEntry = packStfs.files.find((file) => file.path.endsWith(`${firstShort}.milo_xbox`));
  ok(miloEntry, "pack holds first song milo");
  const packMilo = parseRbMilo(await packStfs.readFile(miloEntry));
  same(packMilo.blockCount, 3, "pack song lipsync survives as animated three-part milo");
  ok(packMilo.parts.some((part) => part.visemes.some((name) => name.endsWith("_hi"))), "pack song lipsync has mouth frames");
  const singlePath = path.join(root, "rb_mogg_export_rb3con");
  const singleDir = path.join(packRoot, "single-reextract");
  await fs.mkdir(singleDir);
  const single = await rbImport.extractRbSong(singlePath, 0, { tempDir: singleDir });
  eq(reimported[0].dtaSong.name, single.dtaSong.name, "pack song metadata matches single export");
  eq(reimported[0].dtaSong.tracks, single.dtaSong.tracks, "pack song tracks match single export");
  eq(reimported[0].midiBytes, single.midiBytes, "pack song chart MIDI matches single export");
  assert.deepEqual(await fs.readFile(reimported[0].audio.path), await fs.readFile(single.audio.path), "pack song audio matches single export");
  same(reimported[1].dtaSong.name, "same song", "pack duplicate title metadata");
  same(reimported[2].dtaSong.name, "Same Song", "pack second duplicate title metadata");
  ok(reimported[1].dtaSong.songId !== reimported[2].dtaSong.songId, "duplicate songs get distinct song ids");
  eq(reimported[1].dtaSong.tracks.guitar, [4, 5], "pack second song guitar tracks");
  ok(reimported[2].dtaSong.songLengthMs >= 8000, "pack offset song length includes lead-in");

  const partialDest = path.join(packRoot, "partial_rb3con");
  const partial = await rbExport.exportSongsToRb3Pack(context, [
    { songId: "pack_dup_a", versionId: "imported" },
    { songId: "pack_missing_audio", versionId: "imported" },
    { songId: "pack_dup_b", versionId: "imported" },
  ], partialDest, { displayName: "Partial Pack", onSongError: "skip" });
  same(partial.exported.length, 2, "partial failure pack keeps good songs");
  same(partial.failed.length, 1, "partial failure pack reports skipped song");
  same(partial.failed[0].songId, "pack_missing_audio", "partial failure names skipped song");
  same(partial.exported[0].shortName, "same_song", "partial pack keeps unique short name");
  const partialInspect = await rbImport.inspectRbContainer(partialDest);
  same(partialInspect.songs.length, 2, "partial pack is a valid two-song CON");
  eq((await fs.readdir(packRoot)).filter((name) => name.includes(".tmp-") || name.includes(".autochart-rb3-pack-")), [], "partial failure cleans temp files");

  const emptyDest = path.join(packRoot, "empty_rb3con");
  await assert.rejects(
    () => rbExport.exportSongsToRb3Pack(context, [{ songId: "pack_missing_audio" }], emptyDest),
    (err) => err.code === "RB_PACK_EMPTY",
    "all-failed pack refuses with RB_PACK_EMPTY"
  );
  await assert.rejects(fs.access(emptyDest), "all-failed pack writes no output");
  eq((await fs.readdir(packRoot)).filter((name) => name.includes(".tmp-") || name.includes(".autochart-rb3-pack-")), [], "all-failed pack leaves no temp files");

  const cancelDest = path.join(packRoot, "cancel_rb3con");
  const controller = new AbortController();
  let canceled = null;
  try {
    await rbExport.exportSongsToRb3Pack(context, items, cancelDest, {
      signal: controller.signal,
      onProgress: (event) => { if (event.phase === "packing") controller.abort(); },
    });
  } catch (err) {
    canceled = err;
  }
  ok(canceled && canceled.name === "AbortError", "pack abort rejects with AbortError");
  await assert.rejects(fs.access(cancelDest), "aborted pack writes no output");
  eq((await fs.readdir(packRoot)).filter((name) => name.includes(".tmp-") || name.includes(".autochart-rb3-pack-")), [], "aborted pack cleans temp files");

  const abortDest = path.join(packRoot, "abort_rb3con");
  await assert.rejects(
    () => rbExport.exportSongsToRb3Pack(context, [
      { songId: "pack_dup_a" },
      { songId: "pack_missing_audio" },
      { songId: "pack_dup_b" },
    ], abortDest, { onSongError: "abort" }),
    /No project|audio|file/i,
    "onSongError abort stops the pack"
  );
  await assert.rejects(fs.access(abortDest), "aborted-by-policy pack writes no output");
  eq((await fs.readdir(packRoot)).filter((name) => name.includes(".tmp-") || name.includes(".autochart-rb3-pack-")), [], "policy abort cleans temp files");
}

async function listFilesRecursive(dir, base = dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await listFilesRecursive(full, base));
    else files.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return files;
}

function maxOggPageLength(moggBytes) {
  const header = parseMoggHeader(moggBytes);
  const pages = scanOggPages(moggBytes.subarray(header.oggOffset));
  return Math.max(0, ...pages.map((page) => page.length));
}

function dtaScalar(rootNode, key) {
  const node = propNode(rootNode, key);
  return node ? node.items[1]?.value : undefined;
}

async function testRbPs3Export(root, context) {
  const ps3Root = path.join(root, "ps3");
  await fs.mkdir(ps3Root, { recursive: true });
  const work = path.join(root, "ps3-inspect");
  await fs.mkdir(work);
  const con = await readConAudioAndMetadata(path.join(root, "rb_mogg_export_rb3con"), work);
  const short = con.song.shortName;
  const conMidi = await con.stfs.readFile(con.assets.midiEntry);
  const conMilo = await con.stfs.readFile(con.assets.miloEntry);
  const conTex = await con.stfs.readFile(con.assets.artEntry);

  // Single-song PS3 folder: the plain MIDI under a .mid.edat name, the same
  // MOGG and milo as the CON, and unswapped art.
  const singleDest = path.join(ps3Root, "single_pack");
  const single = await rbExport.exportSongToRb3Ps3Folder(context, "rb_mogg_project", singleDest, { versionId: "imported" });
  same(single.format, "rb3-ps3", "PS3 single export format");
  same(single.path, singleDest, "PS3 single export path");
  same(single.shortName, short, "PS3 short name matches CON");
  eq((await listFilesRecursive(singleDest)).sort(), [
    "songs/songs.dta",
    `songs/${short}/gen/${short}.milo_ps3`,
    `songs/${short}/gen/${short}_keep.png_ps3`,
    `songs/${short}/${short}.mogg`,
    `songs/${short}/${short}.mid.edat`,
  ].sort(), "PS3 folder layout (.mid.edat, milo_ps3, png_ps3)");
  const singleDtaBytes = await fs.readFile(path.join(singleDest, "songs", "songs.dta"));
  const singleDtaText = singleDtaBytes.toString("latin1");
  ok(singleDtaText.includes("(rating 2)"), "PS3 songs.dta rating 2");
  ok(!singleDtaText.includes("(rating 4)"), "PS3 songs.dta has no rating 4");
  ok(singleDtaText.includes("(encoding latin1)"), "PS3 songs.dta declares latin1");
  const singleRoots = parseDta(singleDtaBytes);
  same(singleRoots.length, 1, "PS3 songs.dta parses to one song");
  same(dtaScalar(singleRoots[0], "rating"), 2, "PS3 rating value is 2");
  same(dtaScalar(singleRoots[0], "encoding"), "latin1", "PS3 encoding value is latin1");
  same(dtaScalar(propNode(singleRoots[0], "song"), "name"), `songs/${short}/${short}`, "PS3 song path resolves inside the pack");
  eq(extractRbSongs(singleDtaBytes).map((song) => song.encoding), ["latin1"], "PS3 dta reads back as latin1");

  const ps3Midi = await fs.readFile(path.join(singleDest, "songs", short, `${short}.mid.edat`));
  eq(ps3Midi, Buffer.from(conMidi), "PS3 MIDI bytes match the CON MIDI");
  same(parseMidi(new Uint8Array(ps3Midi)).division, 480, "PS3 MIDI parses");
  const ps3Milo = await fs.readFile(path.join(singleDest, "songs", short, "gen", `${short}.milo_ps3`));
  eq(ps3Milo, Buffer.from(conMilo), "PS3 milo is byte-identical to the CON milo");
  ok(parseRbMilo(new Uint8Array(ps3Milo)).parts.length === 3, "PS3 milo parses as lipsync");

  const ps3Tex = await fs.readFile(path.join(singleDest, "songs", short, "gen", `${short}_keep.png_ps3`));
  same(ps3Tex.length, conTex.length, "PS3 art has the CON art size");
  eq(ps3Tex.subarray(0, 32), Buffer.from(conTex).subarray(0, 32), "PS3 art header matches the CON art header");
  let unswapped = true;
  for (let i = 32; i + 1 < ps3Tex.length; i += 2) {
    if (conTex[i] !== ps3Tex[i + 1] || conTex[i + 1] !== ps3Tex[i]) { unswapped = false; break; }
  }
  ok(unswapped, "PS3 art is the CON art without the Xbox 16-bit swap");
  eq(
    decodeXboxTexRgba(new Uint8Array(ps3Tex), { swapXbox16: false }).rgba,
    decodeXboxTexRgba(conTex, { swapXbox16: true }).rgba,
    "PS3 art decodes to the CON art pixels",
  );

  const ps3Mogg = await fs.readFile(path.join(singleDest, "songs", short, `${short}.mogg`));
  const ps3Header = parseMoggHeader(new Uint8Array(ps3Mogg));
  same(ps3Header.version, 0x0a, "PS3 MOGG is 0x0A");
  same(ps3Header.encrypted, false, "PS3 MOGG is unencrypted");
  same(ps3Header.channels, con.header.channels, "PS3 MOGG channels match the CON");
  ok(maxOggPageLength(new Uint8Array(ps3Mogg)) < 16384, "PS3 MOGG pages stay under 16 KB");
  ok(maxOggPageLength(con.moggBytes) < 16384, "CON MOGG pages stay under 16 KB");

  // An existing pack folder is never overwritten.
  await assert.rejects(
    () => rbExport.exportSongToRb3Ps3Folder(context, "rb_mogg_project", singleDest, { versionId: "imported" }),
    (err) => err.code === "RB_PS3_PACK_EXISTS",
    "existing PS3 pack folder refused",
  );
  eq(await fs.readFile(path.join(singleDest, "songs", "songs.dta")), singleDtaBytes, "refused export leaves the pack untouched");

  // Latin-1 stamps non-ASCII titles as single bytes; the CON stays UTF-8.
  const latinRecord = makeRecord({
    id: "ps3_latin1",
    title: "Café Song",
    artist: "Björk",
    chartText: fullChart({ offset: 0, parts: ["guitar"] }),
    durationSec: 6,
    extra: { otherTracks: null },
  });
  await libraryStore.saveSong(context, {
    record: latinRecord,
    assets: { audio: { name: "song.wav", mime: "audio/wav", data: pcmWavStereo({ freq: 440, seconds: 6, amp: 0.2 }) }, albumArt: null, background: null },
  });
  const latinDest = path.join(ps3Root, "latin1_pack");
  const latin = await rbExport.exportSongToRb3Ps3Folder(context, "ps3_latin1", latinDest, { versionId: "imported" });
  const latinDtaBytes = await fs.readFile(path.join(latinDest, "songs", "songs.dta"));
  ok(Buffer.from(latinDtaBytes).includes(0xe9), "PS3 dta stores é as one Latin-1 byte");
  ok(Buffer.from(latinDtaBytes).includes(0xf6), "PS3 dta stores ö as one Latin-1 byte");
  ok(!Buffer.from(latinDtaBytes).includes(Buffer.from([0xc3, 0xa9])), "PS3 dta is not UTF-8");
  same(extractRbSongs(latinDtaBytes)[0].name, "Café Song", "PS3 dta title survives Latin-1");
  same(extractRbSongs(latinDtaBytes)[0].artist, "Björk", "PS3 dta artist survives Latin-1");
  const latinConDest = path.join(ps3Root, "latin1con_rb3con");
  await rbExport.exportSongToRb3Con(context, "ps3_latin1", latinConDest, { versionId: "imported" });
  const latinCon = await readConAudioAndMetadata(latinConDest, work);
  ok(Buffer.from(latinCon.dtaBytes).includes(Buffer.from([0xc3, 0xa9])), "CON dta stores é as UTF-8 (unchanged)");
  const latinConText = Buffer.from(latinCon.dtaBytes).toString("utf8");
  ok(latinConText.includes("(rating 4)"), "CON dta keeps rating 4");
  ok(latinConText.includes("(encoding utf8)"), "CON dta keeps utf8");
  same(latin.shortName, latinCon.song.shortName, "Latin-1 song keeps its short name on both targets");

  // Multi-song PS3 pack: one folder, one songs.dta, same progress/cancel.
  const packItems = [
    { songId: "rb_mogg_project", versionId: "imported" },
    { songId: "pack_dup_a", versionId: "imported" },
    { songId: "pack_dup_b", versionId: "imported" },
  ];
  const packDest = path.join(ps3Root, "multi_pack");
  const progress = [];
  const pack = await rbExport.exportSongsToRb3Ps3Pack(context, packItems, packDest, {
    onProgress: (event) => progress.push(event),
  });
  same(pack.format, "rb3-ps3-pack", "PS3 pack export format");
  same(pack.path, packDest, "PS3 pack export path");
  same(pack.exported.length, 3, "PS3 pack exports three songs");
  same(pack.failed.length, 0, "PS3 pack has no failed songs");
  ok(progress.some((event) => event.phase === "preparing" && event.total === 3), "PS3 pack emits preparing progress");
  ok(progress.some((event) => event.phase === "packing" && event.total > 0), "PS3 pack emits packing progress");
  ok(progress.filter((event) => event.phase === "packing").every((event) => event.done <= event.total), "PS3 packing progress within total");
  same(pack.exported[1].shortName, "same_song", "PS3 pack first duplicate keeps base short name");
  same(pack.exported[2].shortName, "same_song_2", "PS3 pack second duplicate gets _2 short name");
  const packDtaBytes = await fs.readFile(path.join(packDest, "songs", "songs.dta"));
  const packRoots = parseDta(packDtaBytes);
  same(packRoots.length, 3, "PS3 pack songs.dta lists every song");
  ok(packRoots.every((rootNode) => dtaScalar(rootNode, "rating") === 2), "every PS3 pack song is rating 2");
  eq(extractRbSongs(packDtaBytes).map((song) => song.name), ["Synth Export", "same song", "Same Song"], "PS3 pack dta order matches the pack");
  for (const song of pack.exported) {
    const files = (await listFilesRecursive(path.join(packDest, "songs", song.shortName))).sort();
    eq(files, [
      `gen/${song.shortName}.milo_ps3`,
      `gen/${song.shortName}_keep.png_ps3`,
      `${song.shortName}.mogg`,
      `${song.shortName}.mid.edat`,
    ].sort(), `PS3 pack song ${song.shortName} layout`);
  }
  eq((await fs.readdir(ps3Root)).filter((name) => name.startsWith(".autochart-rb3-ps3")), [], "PS3 pack leaves no temp folders");

  // A canceled pack leaves nothing behind.
  const cancelDest = path.join(ps3Root, "cancel_pack");
  const controller = new AbortController();
  let canceled = null;
  try {
    await rbExport.exportSongsToRb3Ps3Pack(context, packItems, cancelDest, {
      signal: controller.signal,
      onProgress: (event) => { if (event.phase === "packing") controller.abort(); },
    });
  } catch (err) {
    canceled = err;
  }
  ok(canceled && canceled.name === "AbortError", "PS3 pack abort rejects with AbortError");
  await assert.rejects(fs.access(cancelDest), "aborted PS3 pack writes no folder");
  eq((await fs.readdir(ps3Root)).filter((name) => name.startsWith(".autochart-rb3-ps3")), [], "aborted PS3 pack cleans temp folders");

  // An all-failed pack refuses and writes nothing.
  const emptyDest = path.join(ps3Root, "empty_pack");
  await assert.rejects(
    () => rbExport.exportSongsToRb3Ps3Pack(context, [{ songId: "pack_missing_audio" }], emptyDest),
    (err) => err.code === "RB_PACK_EMPTY",
    "all-failed PS3 pack refuses with RB_PACK_EMPTY",
  );
  await assert.rejects(fs.access(emptyDest), "all-failed PS3 pack writes no folder");
}

// Save to Rock Band 3 on PS3: songs gather in one "autochart" pack in the
// game's USRDIR, and saving a song again replaces it instead of adding a copy.
async function testRbPs3LibrarySave(root, context) {
  const usrdir = path.join(root, "ps3-usrdir");
  await fs.mkdir(path.join(usrdir, "other_pack", "songs"), { recursive: true });
  await fs.writeFile(path.join(usrdir, "other_pack", "songs", "songs.dta"), "(someone_else (name \"Theirs\"))\n");
  const songsDir = path.join(usrdir, rbExport.RB3_PS3_LIBRARY_PACK, "songs");
  const first = await rbExport.saveSongToRb3Ps3Library(context, "rb_mogg_project", usrdir, { versionId: "imported" });
  same(first.format, "rb3-ps3", "PS3 library save format");
  same(first.path, path.join(songsDir, first.shortName), "PS3 library save writes the song folder in the autochart pack");
  const [second, third] = await Promise.all([
    rbExport.saveSongToRb3Ps3Library(context, "ps3_latin1", usrdir, { versionId: "imported" }),
    rbExport.saveSongToRb3Ps3Library(context, "rb_mogg_project", usrdir, { versionId: "imported" }),
  ]);
  same(third.shortName, first.shortName, "saving a song again keeps its short name");
  const dtaBytes = await fs.readFile(path.join(songsDir, "songs.dta"));
  const songs = extractRbSongs(dtaBytes);
  eq(songs.map((song) => song.shortName || song.id).sort(), [first.shortName, second.shortName].sort(), "PS3 library dta lists each song once");
  ok(Buffer.from(dtaBytes).includes(0xe9), "PS3 library dta stays Latin-1 after a merge");
  ok(parseDta(dtaBytes).every((rootNode) => dtaScalar(rootNode, "rating") === 2), "PS3 library songs stay rating 2");
  eq((await fs.readdir(songsDir)).sort(), [first.shortName, second.shortName, "songs.dta"].sort(), "PS3 library leaves no temp or old folders");
  eq((await listFilesRecursive(first.path)).sort(), [
    `gen/${first.shortName}.milo_ps3`,
    `gen/${first.shortName}_keep.png_ps3`,
    `${first.shortName}.mogg`,
    `${first.shortName}.mid.edat`,
  ].sort(), "re-saved PS3 library song layout");
  same(await fs.readFile(path.join(usrdir, "other_pack", "songs", "songs.dta"), "utf8"), "(someone_else (name \"Theirs\"))\n", "other packs are left alone");
}

// Two projects with one title never replace each other's Rock Band 3 save.
async function testRbSaveIdentity(root, context) {
  const chartText = fullChart({ offset: 0, parts: ["guitar"] });
  const seed = async (id, createdAt, album, title = "Twice Told") => {
    const record = makeRecord({ id, title, artist: "Band", chartText, durationSec: 6 });
    record.createdAt = createdAt;
    record.meta.album = album;
    await libraryStore.saveSong(context, {
      record,
      assets: { audio: { name: "song.wav", mime: "audio/wav", data: pcmWavStereo({ freq: 440, seconds: 6, amp: 0.2 }) }, albumArt: null, background: null },
    });
  };
  await seed("rb_studio", 5001, "Studio");
  await seed("rb_live", 5002, "Live");
  const folder = path.join(root, "con-library");
  await fs.mkdir(folder);
  const songOf = async (file) => {
    const bytes = await fs.readFile(file);
    const container = await openStfs({ size: bytes.length, read: async (at, length) => bytes.subarray(at, at + length) });
    const [dta] = extractRbSongs(await container.readFile(container.findFile("songs/songs.dta")));
    return { shortName: dta.shortName, songId: dta.songId };
  };
  const list = async () => (await fs.readdir(folder)).sort();
  const save = async (id) => path.basename((await rbExport.saveSongToRb3ConFolder(context, id, folder)).path);
  const first = "twice_told_rb3con";
  const second = "twice_told_2_rb3con";

  eq(await Promise.all([save("rb_studio"), save("rb_live")]), [first, second], "two at once");
  const studio = await songOf(path.join(folder, first));
  const live = await songOf(path.join(folder, second));
  eq([studio.shortName, live.shortName], ["twice_told", "twice_told_2"], "unique short names");
  ok(studio.songId !== live.songId, "unique song ids");
  eq([await save("rb_live"), await save("rb_studio")], [second, first], "each replaces its own");
  await libraryStore.patchSong(context, { record: { id: "rb_live", meta: { album: "Live, remastered", charter: "Me" } }, assets: {} });
  await seed("rb_live_again", 5002, "Live");
  eq([await save("rb_live"), await save("rb_live_again")], [second, second], "edited and reopened");
  eq(await songOf(path.join(folder, second)).then((song) => [song.shortName, song.songId]), [live.shortName, live.songId], "same ids after edits");
  eq(await list(), [second, first], "no third package");
  await libraryStore.patchSong(context, { record: { id: "rb_live", meta: { title: "Twice Told (Live)" } }, assets: {} });
  eq(await save("rb_live"), second, "a renamed song keeps its package");
  await libraryStore.patchSong(context, { record: { id: "rb_live", meta: { title: "Twice Told" } }, assets: {} });

  // A package Autochart didn't make is never replaced.
  await fs.writeFile(path.join(folder, first), "someone else's");
  eq(await save("rb_studio"), "twice_told_3_rb3con", "the next free name");
  same(await fs.readFile(path.join(folder, first), "utf8"), "someone else's", "left alone");

  // A package saved before, seeded from the project id and details.
  const legacyFolder = path.join(root, "con-legacy");
  await fs.mkdir(legacyFolder);
  const legacyId = generateRbSongId({ projectId: "rb_studio", title: "Twice Told", artist: "Band", charter: "" });
  await rbExport.exportSongToRb3Con(context, "rb_studio", path.join(legacyFolder, first), { songIdValue: legacyId });
  const resaved = await rbExport.saveSongToRb3ConFolder(context, "rb_studio", legacyFolder);
  eq([path.basename(resaved.path), (await songOf(resaved.path)).songId], [first, legacyId], "an earlier save keeps its song id");
  await rbExport.exportSongToRb3Con(context, "rb_studio", resaved.path);
  same((await songOf(resaved.path)).songId, legacyId, "and through the save dialog");

  // Export all, twice and in another order.
  const all = path.join(root, "con-all");
  await fs.mkdir(all);
  const exportAll = async (ids) => {
    const taken = new Set();
    const names = [];
    for (const id of ids) names.push(path.basename((await rbExport.saveSongToRb3ConFolder(context, id, all, {}, taken)).path));
    return names;
  };
  eq(await exportAll(["rb_studio", "rb_live"]), [first, second], "Export all");
  eq(await exportAll(["rb_live", "rb_studio"]), [second, first], "Export all again");
  eq((await fs.readdir(all)).sort(), [second, first], "no extra packages");

  // PS3: one songs.dta for every project.
  const usrdir = path.join(root, "ps3-identity");
  const songsDir = path.join(usrdir, rbExport.RB3_PS3_LIBRARY_PACK, "songs");
  await fs.mkdir(songsDir, { recursive: true });
  await fs.writeFile(path.join(songsDir, "songs.dta"), '(twice_told (name "Theirs") (song_id 12))\n');
  const ps3 = (id) => rbExport.saveSongToRb3Ps3Library(context, id, usrdir);
  const [a, b] = await Promise.all([ps3("rb_studio"), ps3("rb_live")]);
  eq([a.shortName, b.shortName], ["twice_told_2", "twice_told_3"], "names no one has");
  await libraryStore.patchSong(context, { record: { id: "rb_live", meta: { title: "Twice Told (Live)" } }, assets: {} });
  eq([(await ps3("rb_studio")).shortName, (await ps3("rb_live")).shortName], [a.shortName, b.shortName], "a renamed song keeps its entry");
  eq((await ps3("rb_live_again")).shortName, b.shortName, "a reopened project too");
  const songs = extractRbSongs(await fs.readFile(path.join(songsDir, "songs.dta")));
  eq(songs.map((song) => song.shortName).sort(), ["twice_told", a.shortName, b.shortName].sort(), "one entry each");
  same(songs.find((song) => song.shortName === "twice_told").songId, 12, "their entry is left alone");
  eq(new Set(songs.map((song) => song.songId)).size, 3, "song ids stay apart");

  // Something changes the pack while a song is being built.
  const dtaPath = path.join(songsDir, "songs.dta");
  const saveWhile = async (id, change) => {
    const { copyFile } = fs;
    let changed = false;
    fs.copyFile = async (from, to, ...rest) => {
      if (!changed && String(to).includes(".autochart-stage-")) {
        changed = true;
        const parts = String(to).split(path.sep);
        await change(parts[parts.lastIndexOf("songs") + 1]); // the chosen short name
      }
      return copyFile(from, to, ...rest);
    };
    try {
      return await ps3(id);
    } finally {
      fs.copyFile = copyFile;
    }
  };
  const addEntry = (name) => fs.appendFile(dtaPath, `(${name} (name "Added") (song_id 77))\n`);
  await seed("rb_other", 5003, "Other", "Third Song");
  await saveWhile("rb_other", () => addEntry("added_meanwhile"));
  ok((await fs.readFile(dtaPath, "latin1")).includes("added_meanwhile"), "an entry added during a save stays");

  await seed("rb_taken", 5004, "Taken", "Fourth Song");
  await assert.rejects(saveWhile("rb_taken", addEntry), /holds a different song/, "its short name taken by an entry");
  same(extractRbSongs(await fs.readFile(dtaPath)).find((song) => song.shortName === "fourth_song").songId, 77, "their entry stays");
  await seed("rb_folder", 5005, "Folder", "Fifth Song");
  await assert.rejects(saveWhile("rb_folder", async (name) => {
    await fs.mkdir(path.join(songsDir, name));
    await fs.writeFile(path.join(songsDir, name, "theirs"), "theirs");
  }), /holds a different song/, "its short name taken by a folder");
  same(await fs.readFile(path.join(songsDir, "fifth_song", "theirs"), "utf8"), "theirs", "their folder stays");
}

// Save to Rock Band 3 finds the game's songs folder from a folder near it.
async function testRb3SongsFolderResolve(root) {
  const base = path.join(root, "resolve");
  const resolve = rbExport.resolveRb3SongsFolder;
  const rpcs3 = path.join(base, "rpcs3");
  const usrdirUs = path.join(rpcs3, "dev_hdd0", "game", "BLUS30463", "USRDIR");
  await fs.mkdir(usrdirUs, { recursive: true });
  same(await resolve("rb3-ps3", rpcs3), usrdirUs, "PS3: emulator folder finds the US game's USRDIR");
  same(await resolve("rb3-ps3", path.join(rpcs3, "dev_hdd0")), usrdirUs, "PS3: dev_hdd0 finds USRDIR");
  same(await resolve("rb3-ps3", path.join(rpcs3, "dev_hdd0", "game")), usrdirUs, "PS3: dev_hdd0/game finds USRDIR");
  same(await resolve("rb3-ps3", usrdirUs), usrdirUs, "PS3: USRDIR is used as picked");
  const eu = path.join(base, "eu", "dev_hdd0");
  const usrdirEu = path.join(eu, "game", "BLES00986", "USRDIR");
  await fs.mkdir(usrdirEu, { recursive: true });
  same(await resolve("rb3-ps3", eu), usrdirEu, "PS3: finds the European game too");
  const empty = path.join(base, "empty", "dev_hdd0");
  await fs.mkdir(empty, { recursive: true });
  await assert.rejects(() => resolve("rb3-ps3", empty), /Couldn't find Rock Band 3/, "PS3: dev_hdd0 without the game is refused");
  const drive = path.join(base, "usb");
  await fs.mkdir(drive, { recursive: true });
  same(await resolve("rb3-ps3", drive), drive, "PS3: any other folder is used as picked");

  const xenia = path.join(base, "xenia");
  const songs = path.join(xenia, "content", "0000000000000000", "45410914", "00000001");
  await fs.mkdir(songs, { recursive: true });
  await fs.mkdir(path.join(xenia, "content", "E000ABCDEF012345", "45410914"), { recursive: true });
  same(await resolve("rb3-xbox360", xenia), songs, "Xbox: Xenia folder finds the default profile's songs folder");
  same(await resolve("rb3-xbox360", path.join(xenia, "content")), songs, "Xbox: content folder finds the songs folder");
  same(await resolve("rb3-xbox360", path.join(xenia, "content", "0000000000000000")), songs, "Xbox: profile folder finds the songs folder");
  same(await resolve("rb3-xbox360", songs), songs, "Xbox: songs folder is used as picked");
  const wine = path.join(base, "wine");
  await fs.mkdir(path.join(wine, "Content"), { recursive: true });
  same(await resolve("rb3-xbox360", wine), path.join(wine, "Content", "0000000000000000", "45410914", "00000001"), "Xbox: a capitalized Content folder is found");
  same(await resolve("rb3-xbox360", drive), drive, "Xbox: any other folder is used as picked");
}

async function testErrorsAndAtomicity(root, context) {
  // Missing audio.
  const chartText = fullChart({ offset: 0, parts: ["guitar", "bass", "drums", "keys"] });
  const noAudioRecord = makeRecord({ id: "rb_no_audio", title: "No Audio", artist: "A", chartText, durationSec: 6 });
  await libraryStore.saveSong(context, {
    record: noAudioRecord,
    assets: { albumArt: null, background: null },
  });
  const dest = path.join(root, "errors_rb3con");
  await assert.rejects(
    () => rbExport.exportSongToRb3Con(context, "rb_no_audio", dest),
    (err) => err.code === "RB_NO_AUDIO" && /Add song audio before exporting to Rock Band 3/.test(err.message),
    "missing audio refused cleanly"
  );

  // Empty chart.
  const emptyRecord = makeRecord({ id: "rb_empty_chart", title: "Empty", artist: "A", chartText: "[Song]\n{\n  Resolution = 192\n}\n", durationSec: 6 });
  await libraryStore.saveSong(context, {
    record: emptyRecord,
    assets: { audio: { name: "song.wav", mime: "audio/wav", data: pcmWavStereo({ freq: 440, seconds: 6, amp: 0.2 }) }, albumArt: null, background: null },
  });
  await assert.rejects(
    () => rbExport.exportSongToRb3Con(context, "rb_empty_chart", dest),
    /notes\.chart|at least one guitar|part/i,
    "empty chart refused cleanly"
  );

  // Symlink destination refused.
  const goodChart = fullChart({ offset: 0, parts: ["guitar"] });
  const goodRecord = makeRecord({ id: "rb_good", title: "Good Song", artist: "Good Artist", chartText: goodChart, durationSec: 6 });
  await libraryStore.saveSong(context, {
    record: goodRecord,
    assets: { audio: { name: "song.wav", mime: "audio/wav", data: pcmWavStereo({ freq: 440, seconds: 6, amp: 0.2 }) }, albumArt: null, background: null },
  });
  const target = path.join(root, "symlink-target");
  await fs.writeFile(target, "target bytes");
  const linkDest = path.join(root, "symlink_rb3con");
  await fs.symlink(target, linkDest);
  const png = await (await import("../shared/rbTex.js")).encodeRgbaToPng(256, 256, makeArtPng().rgba);
  await assert.rejects(
    () => rbExport.exportSongToRb3Con(context, "rb_good", linkDest, { albumArt: { name: "album.png", data: png } }),
    /regular file/,
    "symlink destination refused"
  );
  same(await fs.readFile(target, "utf8"), "target bytes", "symlink target untouched");
  const dirDest = path.join(root, "directory-dest");
  await fs.mkdir(dirDest);
  await assert.rejects(
    () => rbExport.exportSongToRb3Con(context, "rb_good", dirDest, { albumArt: { name: "album.png", data: png } }),
    /regular file/,
    "directory destination refused"
  );

  // Failed export never clobbers an existing file and leaves no temp files.
  const existing = path.join(root, "existing_rb3con");
  await fs.writeFile(existing, "keep these bytes");
  const badRecord = makeRecord({ id: "rb_bad_audio", title: "Bad Audio", artist: "A", chartText: goodChart, durationSec: 6 });
  await libraryStore.saveSong(context, {
    record: badRecord,
    assets: { audio: { name: "song.wav", mime: "audio/wav", data: bytes("not really audio bytes") }, albumArt: null, background: null },
  });
  await assert.rejects(
    () => rbExport.exportSongToRb3Con(context, "rb_bad_audio", existing, { albumArt: { name: "album.png", data: png } }),
    /Could not|decode|audio/i,
    "bad audio export fails"
  );
  same(await fs.readFile(existing, "utf8"), "keep these bytes", "failed export leaves existing destination untouched");
  const leftovers = (await fs.readdir(root)).filter((name) => name.includes(".tmp-") || name.startsWith(".rb-export-"));
  eq(leftovers, [], "failed export leaves no temp files");

  // Successful export replaces an existing regular file atomically.
  const okDest = path.join(root, "replace_rb3con");
  await fs.writeFile(okDest, "old");
  const result = await rbExport.exportSongToRb3Con(context, "rb_good", okDest, { albumArt: { name: "album.png", data: png } });
  ok(result.size > 1000, "successful export replaces destination");
  ok((await fs.readFile(okDest)).length > 1000, "existing regular file replaced");
  eq((await fs.readdir(root)).filter((name) => name.includes(".tmp-")), [], "success leaves no temp package");

  // A symlinked parent folder is allowed (only the destination file is lstat'ed).
  const realParent = path.join(root, "real-parent");
  await fs.mkdir(realParent);
  const linkedParent = path.join(root, "linked-parent");
  await fs.symlink(realParent, linkedParent, "dir");
  const linkedDest = path.join(linkedParent, "sym_parent_rb3con");
  const linkedResult = await rbExport.exportSongToRb3Con(context, "rb_good", linkedDest, { albumArt: { name: "album.png", data: png } });
  ok(linkedResult.size > 1000, "symlinked parent folder accepted");
  ok((await fs.stat(path.join(realParent, "sym_parent_rb3con"))).isFile(), "package written through symlinked parent");

  // Ranks are 0 unless the part track is in the exported MIDI; band uses present parts only.
  const goodRanks = (await readConDtaProps(path.join(realParent, "sym_parent_rb3con"))).rank;
  const rankValue = (node, key) => {
    const entry = node.items.slice(1).find((item) => item.type === "list" && String(item.items[0]?.value) === key);
    return entry ? Number(entry.items[1]?.value) : null;
  };
  same(rankValue(goodRanks, "guitar"), tierToRbRank("guitar", 3), "present guitar rank uses imported tier");
  same(rankValue(goodRanks, "bass"), 0, "absent bass rank is 0");
  same(rankValue(goodRanks, "drum"), 0, "absent drums rank is 0");
  same(rankValue(goodRanks, "vocals"), 0, "absent vocals rank is 0");
  same(rankValue(goodRanks, "keys"), 0, "absent keys rank is 0");
  same(rankValue(goodRanks, "real_guitar"), tierToRbRank("guitar", 3), "present kept Pro guitar gets a rank");
  same(rankValue(goodRanks, "real_bass"), 0, "absent real bass rank is 0");
  same(rankValue(goodRanks, "real_keys"), 0, "absent real keys rank is 0");
  same(rankValue(goodRanks, "band"), tierToRbRank("band", 3), "band rank uses present part only");

  const noProRecord = makeRecord({
    id: "rb_no_pro",
    title: "No Pro",
    artist: "Rank Artist",
    chartText: fullChart({ offset: 0, parts: ["guitar"] }),
    durationSec: 6,
    extraMeta: {
      partTiers: { diff_guitar: 2, diff_bass: 5, diff_drums: 4, diff_keys: 6, diff_vocals: 5, diff_band: 6 },
    },
    extra: { otherTracks: null },
  });
  await libraryStore.saveSong(context, {
    record: noProRecord,
    assets: { audio: { name: "song.wav", mime: "audio/wav", data: pcmWavStereo({ freq: 440, seconds: 6, amp: 0.2 }) }, albumArt: null, background: null },
  });
  const noProDest = path.join(root, "no_pro_rb3con");
  await rbExport.exportSongToRb3Con(context, "rb_no_pro", noProDest, { albumArt: { name: "album.png", data: png } });
  const noProRanks = (await readConDtaProps(noProDest)).rank;
  same(rankValue(noProRanks, "guitar"), tierToRbRank("guitar", 2), "no-Pro guitar rank");
  for (const key of ["bass", "drum", "vocals", "keys", "real_guitar", "real_bass", "real_keys"]) {
    same(rankValue(noProRanks, key), 0, `no-Pro absent ${key} rank is 0`);
  }
  same(rankValue(noProRanks, "band"), tierToRbRank("band", 2), "no-Pro band rank uses present guitar only, not stale band tier");
  // A part that came without a tier gets the app's; the charter's stays.
  noProRecord.meta.partTiers = { diff_bass: 5 };
  await libraryStore.saveSong(context, { record: noProRecord });
  const ratedDest = path.join(root, "rated_rb3con");
  await rbExport.exportSongToRb3Con(context, "rb_no_pro", ratedDest, { albumArt: { name: "album.png", data: png }, tiers: { guitar: 4, drums: 6 } });
  const ratedRanks = (await readConDtaProps(ratedDest)).rank;
  same(rankValue(ratedRanks, "guitar"), tierToRbRank("guitar", 4), "guitar rank from the app's tier");
  same(rankValue(ratedRanks, "drum"), 0, "still nothing for absent drums");
  same(rankValue(ratedRanks, "band"), tierToRbRank("band", 4), "band rank follows it");
  validateSongsDtaShape(await (async () => {
    const conBuf = await fs.readFile(noProDest);
    const src = { size: conBuf.length, async read(o, l) { return new Uint8Array(conBuf.buffer, conBuf.byteOffset + o, l); } };
    return (await openStfs(src)).readFile("songs/songs.dta");
  })(), { channels: 10 });

  testMissingQueueHelpers();
}

async function main() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "autochart-rb-export-"));
  try {
    const context = {
      userDataPath: path.join(root, "user-data"),
      projectsFolder: path.join(root, "projects"),
      cacheFolder: path.join(root, "cache"),
    };
    await testRbMoggExport(root, context);
    await testFolderStemsExport(root, context);
    await testSeparatedStemsExport(root, context);
    await testBackingOnlyExport(root, context);
    await testSyncOffsetExport(root, context);
    await testRbPackExport(root, context);
    await testRbPs3Export(root, context);
    await testRbPs3LibrarySave(root, context);
    await testRbSaveIdentity(root, context);
    await testRb3SongsFolderResolve(root);
    await testRbFillMissingExport(root, context);
    await testRbLipsyncOverrunExport(root, context);
    await testErrorsAndAtomicity(root, context);
    console.log(`rb export: ${checks} checks passed`);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error.stack || error.message || error);
  process.exitCode = 1;
});
