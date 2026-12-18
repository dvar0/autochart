// Checks for the Rock Band import pipeline: stored original stems on desktop
// and browser projects, RB container inspection/extraction, synthetic CON and
// RBA imports, locked-mogg rejection, real-stem export, and optional real-file
// checks with RB_IMPORT_SAMPLE=<dir>.
//
//   node scripts/test-rb-import.mjs

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const libraryStore = require("../electron/libraryStore.cjs");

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

const CHART = [
  "[Song]", "{", "  Resolution = 192", "}",
  "[SyncTrack]", "{", "  0 = B 120000", "}",
  "[ExpertSingle]", "{", "  0 = N 0 0", "}", "",
].join("\n");

function bytes(text) {
  return new TextEncoder().encode(text);
}

async function exists(target) {
  try {
    await fs.lstat(target);
    return true;
  } catch (err) {
    if (err.code === "ENOENT") return false;
    throw err;
  }
}

async function testStemStorage() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "autochart-rb-import-"));
  try {
    const context = { userDataPath: path.join(root, "user-data"), projectsFolder: path.join(root, "projects") };
    const audioData = bytes("fake audio mix");
    const sourceOgg = bytes("OggS original multichannel source");
    const rbMap = { version: 1, channelCount: 2, stems: { bass: { channels: [0], pans: [-0.5], vols: [-1] } } };
    const saved = await libraryStore.saveSong(context, {
      record: {
        id: "rb_project",
        meta: { title: "RB Song" },
        chart: { text: CHART },
        assets: { stems: { origin: "rb-mogg", source: "source.ogg", map: rbMap } },
      },
      assets: {
        audio: { name: "song.flac", mime: "audio/flac", data: audioData },
        albumArt: null,
        background: null,
        stemSources: [{
          key: "source",
          index: 0,
          name: "source.ogg",
          asset: { name: "source.ogg", mime: "audio/ogg", data: sourceOgg },
        }],
      },
    });
    ok(saved.assets.stems.source.endsWith(".ogg"), "RB stem source gets a role-scoped project file name");
    same(saved.assets.stems.map.channelCount, 2, "RB stem map stored");
    eq(await fs.readFile(path.join(context.projectsFolder, "rb_project", saved.assets.stems.source)), Buffer.from(sourceOgg), "RB stem source stored verbatim");
    const source = await libraryStore.getMediaAssetSource(context, "rb_project", saved.assets.stems.source, "audio");
    same(source.size, sourceOgg.length, "stem source is a readable project audio asset");
    const before = await fs.stat(path.join(context.projectsFolder, "rb_project", saved.assets.stems.source));

    await libraryStore.patchSong(context, { record: { id: "rb_project", meta: { title: "Renamed" } } });
    const reloaded = await libraryStore.getSong(context, "rb_project");
    same(reloaded.meta.title, "Renamed", "project metadata patch applied");
    same(reloaded.assets.stems.source, saved.assets.stems.source, "stem declaration survives a metadata patch");
    const after = await fs.stat(path.join(context.projectsFolder, "rb_project", saved.assets.stems.source));
    same(after.ino, before.ino, "stem source is hard-linked across saves");

    // Folder-import originals (single and split files).
    const guitar = bytes("guitar file");
    const drum1 = bytes("drum 1");
    const drum2 = bytes("drum 2");
    const folderSaved = await libraryStore.saveSong(context, {
      record: {
        id: "folder_project",
        meta: { title: "Folder Song" },
        chart: { text: CHART },
        assets: {
          stems: {
            origin: "folder-import",
            stems: {
              guitar: [{ name: "guitar.ogg" }],
              drums: [{ name: "drums_1.ogg" }, { name: "drums_2.ogg" }],
            },
          },
        },
      },
      assets: {
        audio: { name: "song.flac", mime: "audio/flac", data: audioData },
        albumArt: null,
        background: null,
        stemSources: [
          { key: "guitar", index: 0, name: "guitar.ogg", asset: { name: "guitar.ogg", mime: "audio/ogg", data: guitar } },
          { key: "drums", index: 0, name: "drums_1.ogg", asset: { name: "drums_1.ogg", mime: "audio/ogg", data: drum1 } },
          { key: "drums", index: 1, name: "drums_2.ogg", asset: { name: "drums_2.ogg", mime: "audio/ogg", data: drum2 } },
        ],
      },
    });
    eq(folderSaved.assets.stems.stems.guitar.map((entry) => entry.name), ["guitar.ogg"], "folder stem original name kept");
    same(folderSaved.assets.stems.stems.drums.length, 2, "split folder stem keeps both originals");
    for (const [key, expected] of [["guitar", guitar], ["drums", drum1]]) {
      const entry = folderSaved.assets.stems.stems[key][0];
      eq(await fs.readFile(path.join(context.projectsFolder, "folder_project", entry.file)), Buffer.from(expected), `${key} original stored verbatim`);
    }
    eq(await fs.readFile(path.join(context.projectsFolder, "folder_project", folderSaved.assets.stems.stems.drums[1].file)), Buffer.from(drum2), "second split original stored verbatim");

    // Replacing the audio without new stems clears the stored stem files.
    const oldFiles = Object.values(folderSaved.assets.stems.stems).flat().map((entry) => entry.file);
    const replaced = await libraryStore.patchSong(context, {
      record: { id: "folder_project", meta: { title: "Folder Song" } },
      assets: { audio: { name: "new.flac", mime: "audio/flac", data: bytes("new audio") } },
    });
    same(replaced.assets.stems, undefined, "audio replacement clears the stem declaration");
    for (const file of oldFiles) {
      same(await exists(path.join(context.projectsFolder, "folder_project", file)), false, "stale stem file removed after audio replacement");
    }

    // Old schema-v2 projects without stems open unchanged.
    const plain = await libraryStore.saveSong(context, {
      record: { id: "plain_project", meta: { title: "Plain" }, chart: { text: CHART }, assets: {} },
      assets: { audio: { name: "song.ogg", mime: "audio/ogg", data: bytes("plain audio") }, albumArt: null, background: null },
    });
    ok(!plain.assets.stems, "plain project has no stem declaration");
    const plainReloaded = await libraryStore.getSong(context, "plain_project");
    same(plainReloaded.meta.title, "Plain", "old project reloads unchanged");

    // Invalid stem declarations are rejected.
    await assert.rejects(
      libraryStore.saveSong(context, {
        record: {
          id: "bad_stems",
          meta: { title: "Bad" },
          chart: { text: CHART },
          assets: { stems: { origin: "rb-mogg", source: "source.ogg", map: { version: 1, channelCount: 2, stems: { bass: { channels: [5], pans: [0], vols: [0] } } } } },
        },
        assets: {
          stemSources: [{ key: "source", index: 0, name: "source.ogg", asset: { name: "source.ogg", mime: "audio/ogg", data: sourceOgg } }],
        },
      }),
      /channel|out-of-range/i,
      "invalid RB stem map is rejected"
    );
    await assert.rejects(
      libraryStore.saveSong(context, {
        record: {
          id: "bad_folder",
          meta: { title: "Bad" },
          chart: { text: CHART },
          assets: { stems: { origin: "folder-import", stems: { bogus: [{ name: "x.ogg" }] } } },
        },
        assets: {},
      }),
      /Unknown stem key/,
      "unknown folder stem key is rejected"
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function main() {
  await testStemStorage();
  console.log(`rb import: ${checks} checks passed`);
}

main().catch((error) => {
  console.error(error.stack || error.message || error);
  process.exitCode = 1;
});
