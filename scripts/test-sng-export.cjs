#!/usr/bin/env node
"use strict";

// The desktop's .sng export: one file holding what the folder export of the
// same song writes, saved safely, that opens again as the same project.

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const library = require("../electron/libraryStore.cjs");
const { FileCapabilityRegistry } = require("../electron/fileCapabilities.cjs");
const { resolveLibrarySavePayload } = require("../electron/libraryPayload.cjs");
const { extractSngFile, packSngFile, readSngFileIndex, sngFileState } = require("../electron/sngFile.cjs");
const { resolveFfmpegPath } = require("../electron/ffmpegPath.cjs");
const { mimeFromMediaFileName } = require("../electron/mediaAssetPolicy.cjs");
const { mixStemFiles } = require("../electron/stemExport.cjs");
const { writeChartText } = require("../shared/chartWriter.js");

const ROOT = path.resolve(__dirname, "..");
const MiB = 1024 * 1024;
const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");

// Bytes that never repeat with the mask's 256-byte period.
function pattern(length, seed = 1) {
  const bytes = new Uint8Array(length);
  let value = seed;
  for (let i = 0; i < length; i += 1) {
    value = (Math.imul(value, 1103515245) + 12345) >>> 0;
    bytes[i] = value >>> 16;
  }
  return bytes;
}

async function folderFiles(folder) {
  const files = new Map();
  for (const name of (await fs.readdir(folder)).sort()) files.set(name, await fs.readFile(path.join(folder, name)));
  return files;
}

// Everything in a .sng, unmasked the way the format describes it.
async function sngFiles(file) {
  const { sngMetadataToIni } = await import("../shared/sng.js");
  const index = await readSngFileIndex(file);
  const bytes = await fs.readFile(file);
  const files = new Map([["song.ini", Buffer.from(sngMetadataToIni(index.metadata))]]);
  let end = index.files[0]?.offset;
  for (const { name, size, offset } of index.files) {
    assert.equal(offset, end, `${name}: files sit one after another`);
    end = offset + size;
    const data = Buffer.from(bytes.subarray(offset, end));
    for (let i = 0; i < data.length; i += 1) data[i] ^= index.mask[i % 16] ^ (i & 0xff);
    files.set(name, data);
  }
  assert.equal(bytes.length, end, "nothing after the last file");
  return new Map([...files].sort(([a], [b]) => (a < b ? -1 : 1)));
}

function assertSameFiles(actual, expected, label) {
  assert.deepEqual([...actual.keys()].sort(), [...expected.keys()].sort(), `${label}: file names`);
  for (const [name, data] of expected) assert(data.equals(actual.get(name)), `${label}: ${name} differs`);
}

async function testFormat() {
  const { buildSng, iniToSngMetadata, streamSng } = await import("../shared/sng.js");
  const mask = Uint8Array.from({ length: 16 }, (_, i) => i * 17);
  const metadata = iniToSngMetadata("[song]\nname = A; B\nartist = Ünï\nx=\n[other]\ny=1");
  const contents = [
    ["notes.chart", Uint8Array.from({ length: 1000 }, (_, i) => i * 7)],
    ["música.ogg", Uint8Array.from({ length: 70001 }, (_, i) => i * 31 + (i >> 8))],
    ["empty.bin", new Uint8Array(0)],
  ];
  const built = Buffer.concat(buildSng(metadata, contents.map(([name, bytes]) => ({ name, bytes: bytes.slice() })), { mask }));
  assert.equal(sha256(built), "40fd96612ff01e72ac89019d76c7221630fb4637372ed19c1d0b0cffb90021f9", "the browser's .sng is the same as ever");

  // Chunks that don't line up with the mask give the same package.
  for (const size of [1, 255, 256, 1000, 65536, 100000]) {
    const files = contents.map(([name, bytes]) => ({
      name,
      size: bytes.length,
      *chunks() { for (let at = 0; at < bytes.length; at += size) yield bytes.slice(at, at + size); },
    }));
    const parts = [];
    for await (const part of streamSng(metadata, files, { mask })) parts.push(part);
    assert(built.equals(Buffer.concat(parts)), `chunks of ${size} bytes`);
  }
  for (const size of [999, 1001]) {
    await assert.rejects(async () => {
      for await (const part of streamSng([], [{ name: "notes.chart", size, chunks: () => [new Uint8Array(1000)] }])) void part;
    }, /changed while it was being packed/);
  }
}

async function main() {
  await testFormat();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "autochart-sng-export-"));
  try {
    const context = {
      userDataPath: path.join(root, "user-data"),
      projectsFolder: path.join(root, "projects"),
      cacheFolder: path.join(root, "cache"),
    };
    const out = path.join(root, "out");
    const songs = path.join(root, "Songs");
    await fs.mkdir(out);
    await fs.mkdir(songs);
    const video = await fs.readFile(path.join(ROOT, "fixtures", "clone-hero-export", "source-vp9.webm"));
    // The demo song at a lower volume, as a stem (16-bit PCM after a 44-byte header).
    const demo = await fs.readFile(path.join(ROOT, "fixtures", "demo", "autochart-demo-30s.wav"));
    const stemOgg = async (name, volume) => {
      const file = path.join(root, name);
      const wav = Buffer.from(demo);
      for (let at = 44; at + 1 < wav.length; at += 2) wav.writeInt16LE(Math.round(wav.readInt16LE(at) * volume), at);
      execFileSync(resolveFfmpegPath(), ["-hide_banner", "-loglevel", "error", "-i", "pipe:0", "-c:a", "libvorbis", file], { input: wav });
      return fs.readFile(file);
    };
    const stems = { backing: await stemOgg("song.ogg", 0.4), guitar: await stemOgg("guitar.ogg", 0.3) };
    const chartFor = (title, difficulty) => writeChartText([[0, 0, 0], [192, 1, 96], [384, 2, 0]], {
      title, difficulty, resolution: 192, syncLines: ["0 = TS 4", "0 = B 120000"],
    }).text;
    const seed = (id, title, artist = "Test", { withStems = false } = {}) => {
      const versions = ["hard", "expert"].map((difficulty) => ({
        id: `take_${difficulty}`, name: `Take ${difficulty}`, source: "generated", status: "charted",
        settings: { difficulty }, chart: { text: chartFor(title, difficulty) },
      }));
      return library.saveSong(context, {
        record: {
          id, schemaVersion: 2, source: "generated", status: "charted", createdAt: 1, updatedAt: 1,
          meta: { title, artist, album: "Semi; colon", durationSec: 30 },
          settings: { difficulty: "expert", activeVersionId: "take_expert" },
          chart: versions[1].chart, versions,
          assets: { ...(withStems ? { stems: { origin: "folder-import", stems: { backing: [{ name: "song.ogg" }], guitar: [{ name: "guitar.ogg" }] } } } : {}) },
        },
        assets: {
          // Larger than the pieces the export reads and writes.
          audio: { name: "song.ogg", mime: "audio/ogg", data: pattern(3 * MiB + 12345) },
          albumArt: { name: "album.png", mime: "image/png", data: pattern(5000, 2) },
          background: { name: "video.webm", mime: "video/webm", type: "video", data: video },
          ...(withStems ? { stemSources: [
            { key: "backing", index: 0, name: "song.ogg", asset: { name: "song.ogg", mime: "audio/ogg", data: stems.backing } },
            { key: "guitar", index: 0, name: "guitar.ogg", asset: { name: "guitar.ogg", mime: "audio/ogg", data: stems.guitar } },
          ] } : {}),
        },
      });
    };
    await seed("one", "One: Song?");
    await seed("stems", "With stems", "Test", { withStems: true });

    // The same files as the folder export, byte for byte.
    const { iniToSngMetadata, sngMetadataToIni } = await import("../shared/sng.js");
    for (const id of ["one", "stems"]) {
      const folder = path.join(out, id);
      const file = path.join(out, `${id}.sng`);
      const folderOut = await library.exportSongToFolder(context, id, folder);
      const fileOut = await library.exportSongToSng(context, id, file);
      assert.deepEqual(fileOut, { path: file, format: "sng", songId: id, versionId: folderOut.versionId });
      const expected = await folderFiles(folder);
      const ini = iniToSngMetadata(expected.get("song.ini").toString());
      expected.set("song.ini", Buffer.from(sngMetadataToIni(ini)));
      assert(ini.some(([key, value]) => key === "autochart_export" && value === "1"));
      const actual = await sngFiles(file);
      assertSameFiles(actual, expected, id);
      for (const name of ["notes.chart", "song.ogg", "album.png", "video.webm", "autochart.json"]) assert(actual.has(name), `${id}: ${name} missing`);
      assert.equal(actual.has("guitar.ogg"), id === "stems");
      const extracted = path.join(out, "extracted.bin");
      await extractSngFile(file, "song.ogg", extracted);
      assert(expected.get("song.ogg").equals(await fs.readFile(extracted)), "one file taken back out");
      await fs.rm(extracted);
    }
    assert.deepEqual((await fs.readdir(context.projectsFolder)).sort(), ["one", "stems"], "the export's work folder is gone");

    await testReopen({ context, root, out });
    await testReplacing({ context, root, songs, seed });
    console.log(".sng export checks passed");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

// Opens the exported folder and the .sng through the app's own import, over a
// bridge that reads files the way the main process does.
async function testReopen({ root, out }) {
  const { songFoldersFromArchive } = await import("../src/services/songArchives.js");
  const { importSongFolder, saveImportedSong } = await import("../src/services/songImport.js");
  const sender = {};
  const registry = new FileCapabilityRegistry();
  const onDisk = new WeakMap();
  const register = (file, purpose) => {
    const source = onDisk.get(file);
    return source ? registry.register(sender, source, { mime: mimeFromMediaFileName(source), purpose }) : null;
  };
  const work = path.join(root, "work");
  await fs.mkdir(work);
  const taken = [];
  let context = null;
  globalThis.window = {
    autochart: {
      platform: process.platform,
      files: {
        registerLibraryAsset: async (file, role) => register(file, `library:${role}`),
        registerSongPackage: async (file) => register(file, "library:song-package"),
      },
      library: {
        isAvailable: () => true,
        saveSong: async (payload) => library.saveSong(context, await resolveLibrarySavePayload(registry, sender, payload)),
        getSong: (id) => library.getSong(context, id),
        extractSongPackageFile: async ({ token, name, role }) => {
          const source = await registry.consume(sender, token, { purpose: "library:song-package" });
          const dest = path.join(await fs.mkdtemp(path.join(work, "sng-")), name);
          await extractSngFile(source.path, name, dest);
          taken.push(name);
          return registry.register(sender, dest, { mime: mimeFromMediaFileName(name), purpose: `library:${role}` });
        },
        mixSongStems: async ({ tokens }) => {
          const sources = [];
          for (const token of tokens) sources.push((await registry.consume(sender, token, { purpose: "library:audio" })).path);
          const dest = path.join(await fs.mkdtemp(path.join(work, "mix-")), "song.flac");
          await mixStemFiles(sources, dest);
          const { token } = await registry.register(sender, dest, { mime: "audio/flac", purpose: "library:audio" });
          return { token, name: "song.flac", mime: "audio/flac", size: (await fs.stat(dest)).size };
        },
      },
    },
  };
  // Stored media names end in a hash of where the file came from.
  const plainName = (name) => name.replace(/-[0-9a-f]{12}(?=\.\w+$)/, "");
  try {
    const diskFile = async (file) => {
      const picked = new File([await fs.readFile(file)], path.basename(file), { type: mimeFromMediaFileName(file, "") });
      onDisk.set(picked, file);
      return picked;
    };
    const reopen = async (label, files) => {
      context = { userDataPath: path.join(root, "user-data"), projectsFolder: path.join(root, `reopened-${label}`) };
      const imported = await importSongFolder(files);
      const saved = await saveImportedSong(imported);
      const project = await library.getSong(context, saved.id);
      const media = await folderFiles(path.join(context.projectsFolder, saved.id));
      media.delete("song.json");
      return { imported, project, media: new Map([...media].map(([name, data]) => [plainName(name), data])) };
    };
    const comparable = (project) => JSON.parse(JSON.stringify(project, (key, value) =>
      ["id", "createdAt", "updatedAt", "importedAt", "projectPath"].includes(key) ? undefined
        : typeof value === "string" ? plainName(value) : value));
    for (const id of ["one", "stems"]) {
      const folder = path.join(out, id);
      const fromFolder = await reopen(`${id}-folder`, await Promise.all((await fs.readdir(folder)).map((name) => diskFile(path.join(folder, name)))));
      taken.length = 0;
      const [packed] = await songFoldersFromArchive(await diskFile(path.join(out, `${id}.sng`)));
      assert.equal(packed.files.find((file) => file.name === "video.webm") instanceof Blob, false, "the video isn't read into the page");
      const fromSng = await reopen(`${id}-sng`, packed.files);
      assert.deepEqual(taken, [...(id === "stems" ? ["song.ogg", "guitar.ogg"] : []), "video.webm"], "the video, and stems to mix, come straight out of the .sng");
      assert.deepEqual(fromSng.imported.warnings, fromFolder.imported.warnings);
      assert.deepEqual(comparable(fromSng.project), comparable(fromFolder.project), `${id}: the project comes back as from its folder`);
      assert(fromSng.project.versions.some((version) => version.chart.text.includes("[HardSingle]")), `${id}: every take comes back`);
      assertSameFiles(fromSng.media, fromFolder.media, `${id}: reopened media`);
    }

    // In-memory media past what a save takes inline goes through the disk too.
    const { saveSongRecord } = await import("../src/services/songLibrary.js");
    const { mixSongStems } = await import("../src/services/stemMix.js");
    const big = path.join(root, "big");
    await fs.mkdir(big);
    await fs.writeFile(path.join(big, "song.ini"), "[song]\nname = Big\n");
    await fs.writeFile(path.join(big, "song.ogg"), pattern(33 * MiB));
    const demo = path.join(ROOT, "fixtures", "demo", "autochart-demo-30s.wav");
    await fs.copyFile(demo, path.join(big, "guitar.wav"));
    await fs.copyFile(demo, path.join(big, "drums.wav"));
    await packSngFile(big, path.join(out, "big.sng"), null);
    const [{ files }] = await songFoldersFromArchive(await diskFile(path.join(out, "big.sng")));
    const byName = (name) => files.find((file) => file.name === name);
    context = { userDataPath: path.join(root, "user-data"), projectsFolder: path.join(root, "reopened-big") };
    taken.length = 0;
    await saveSongRecord({
      id: "big", schemaVersion: 2, source: "imported-chart", meta: { title: "Big", artist: "Test" }, settings: { difficulty: "expert" },
      chart: { text: chartText() }, versions: [], _blobs: { audio: byName("song.ogg") },
    });
    assert.deepEqual(taken, ["song.ogg"]);
    const saved = await library.getSong(context, "big");
    assert((await fs.readFile(path.join(context.projectsFolder, "big", saved.assets.audio))).equals(await fs.readFile(path.join(big, "song.ogg"))));
    taken.length = 0;
    const mixed = await mixSongStems(byName("guitar.wav"), [byName("drums.wav")]);
    assert.equal(mixed.name, "song.flac", "part stems are mixed by the main process, as from a folder");
    assert.deepEqual(taken, ["guitar.wav", "drums.wav"]);
  } finally {
    delete globalThis.window;
  }
}

function chartText() {
  return writeChartText([[0, 0, 0]], { title: "Big", difficulty: "expert", resolution: 192, syncLines: ["0 = B 120000"] }).text;
}

async function testReplacing({ context, root, songs, seed }) {
  const { buildSng } = await import("../shared/sng.js");
  const names = async () => (await fs.readdir(songs)).sort();
  const save = (id, format) => library.saveSongToCloneHeroLibrary(context, id, songs, { format });
  const own = path.join(songs, "Test - One_ Song_ (Autochart).sng");

  // Saving again updates the song's own file.
  const first = await save("one", "sng");
  assert.deepEqual([first.path, first.format, first.otherCopy], [own, "sng", undefined]);
  await library.patchSong(context, { record: { id: "one", meta: { album: "Second pressing" } }, assets: {} });
  await save("one", "sng");
  assert.match((await sngFiles(own)).get("song.ini").toString(), /^album = Second pressing$/m, "the saved .sng was updated");
  assert.deepEqual(await names(), [path.basename(own)]);

  // Saved the other way too: both stay, and the save says so.
  const folder = await save("one", "folder");
  assert.equal(folder.otherCopy, own);
  const again = await save("one", "sng");
  assert.equal(again.otherCopy, folder.path);
  assert.deepEqual(await names(), [path.basename(folder.path), path.basename(own)]);
  await fs.writeFile(path.join(folder.path, "song.ini"), "[song]\nname = Someone else's\n");
  assert.equal((await save("one", "sng")).otherCopy, undefined, "another charter's folder isn't this song's copy");
  await fs.rm(folder.path, { recursive: true });

  // Never over a file that isn't this song's export.
  const ini = [["name", "One: Song?"], ["artist", "Test"], ["autochart_export", "1"]];
  const chart = () => ({ name: "notes.chart", bytes: pattern(100) });
  const blocked = {
    "someone else's chart": [Buffer.concat(buildSng([["name", "One: Song?"], ["artist", "Test"]], [chart()])), /not exported by Autochart/],
    "another song's export": [Buffer.concat(buildSng([["name", "One_ Song_"], ["artist", "Test"], ["autochart_export", "1"]], [chart()])), /holds a different song/],
    "files the user added": [Buffer.concat(buildSng(ini, [chart(), { name: "highway.png", bytes: pattern(9) }])), /didn't add \(highway\.png\)/],
    "not a .sng": [Buffer.from("notes"), /not exported by Autochart/],
    "a cut .sng": [Buffer.concat(buildSng(ini, [chart()])).subarray(0, 60), /not exported by Autochart/],
  };
  for (const [label, [bytes, message]] of Object.entries(blocked)) {
    await fs.writeFile(own, bytes);
    await assert.rejects(save("one", "sng"), message, label);
    assert(bytes.equals(await fs.readFile(own)), `${label}: left as it was`);
    assert.deepEqual(await names(), [path.basename(own)], `${label}: nothing left behind`);
  }
  // The save dialog asked first.
  await library.exportSongToSng(context, "one", own, { replace: true });
  assert((await sngFiles(own)).has("autochart.json"));

  // A folder or a link in the way.
  const inTheWay = path.join(songs, "folder.sng");
  await fs.mkdir(inTheWay);
  await assert.rejects(library.exportSongToSng(context, "one", inTheWay, { replace: true }), /isn't a plain file/);
  await fs.rmdir(inTheWay);
  if (process.platform !== "win32") {
    await fs.symlink(own, inTheWay);
    await assert.rejects(library.exportSongToSng(context, "one", inTheWay, { replace: true }), /isn't a plain file/);
    await fs.rm(inTheWay);
  }

  // A failed export leaves the last good file and nothing else.
  const before = await fs.readFile(own);
  const project = path.join(context.projectsFolder, "one");
  const cover = path.join(project, (await library.getSong(context, "one")).assets.albumArt);
  await fs.rename(cover, path.join(root, "album.png"));
  await assert.rejects(save("one", "sng"));
  await fs.rename(path.join(root, "album.png"), cover);
  const staged = path.join(root, "staged");
  await fs.mkdir(staged);
  await fs.writeFile(path.join(staged, "song.ini"), "[song]\nname = One\n");
  await fs.writeFile(path.join(staged, "song.ogg"), pattern(MiB));
  await assert.rejects(packSngFile(staged, own, null), /changed while the song was being saved/, "a file that turned up during the save");
  const state = await sngFileState(own);
  const { rename } = fs;
  fs.rename = async () => { throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); };
  try {
    await assert.rejects(packSngFile(staged, own, state), /disk full/);
  } finally {
    fs.rename = rename;
  }
  const { open } = fs;
  fs.open = async (...args) => {
    const handle = await open.apply(fs, args);
    if (String(args[0]).endsWith(".tmp")) {
      let writes = 0;
      const write = handle.write.bind(handle);
      handle.write = async (...rest) => {
        writes += 1;
        if (writes > 1) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
        return write(...rest);
      };
    }
    return handle;
  };
  try {
    await assert.rejects(packSngFile(staged, own, state), /disk full/, "a write that fails partway");
  } finally {
    fs.open = open;
  }
  assert(before.equals(await fs.readFile(own)), "the last good file is intact");
  assert.deepEqual(await names(), [path.basename(own)], "no partial file");

  // Names every system takes, long titles included; Export all numbers doubles.
  const nameOf = (title, artist = "", options) => library.sngFileName({ id: "x", meta: { title, artist } }, options);
  assert.equal(nameOf("CON"), "_CON.sng");
  assert.equal(nameOf('a<b>:"/\\|?*'), "a_b________.sng");
  assert.equal(nameOf("Dots..."), "Dots.sng");
  for (const title of ["x".repeat(400), "歌".repeat(400), "🎸".repeat(400), `${"y ".repeat(200)}.`]) {
    for (const options of [{}, { copy: true }, { suffix: " (12)" }]) {
      const name = nameOf(title, "Artist", options);
      assert(Buffer.byteLength(name) <= 220 && name.length <= 140, `${name.length} characters`);
      assert(name.isWellFormed?.() ?? true);
      assert.doesNotMatch(name.replace(/( \(12\)| \(Autochart\))?\.sng$/, ""), /[. ]$/);
    }
  }
  const batch = path.join(root, "batch");
  await fs.mkdir(batch);
  await seed("twin", "One: Song?");
  const takenNames = new Set();
  for (const id of ["one", "twin"]) await library.exportSongIntoFolder(context, id, batch, takenNames, { format: "sng" });
  assert.deepEqual((await fs.readdir(batch)).sort(), ["Test - One_ Song_ (2).sng", "Test - One_ Song_.sng"]);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
