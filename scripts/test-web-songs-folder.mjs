// The browser's save into the game's songs folder, over a fake directory
// handle: each project keeps its own folder.
//
//   node scripts/test-web-songs-folder.mjs

import assert from "node:assert/strict";
import { writeSongFolder } from "../src/web/songsFolderSave.js";
import { buildSongIni } from "../shared/songIni.js";
import { buildProjectFile } from "../shared/projectFile.js";
import { numberedName, pickExportName } from "../shared/exportIdentity.js";

function directory(name) {
  const children = new Map();
  const missing = () => Object.assign(new Error("not found"), { name: "NotFoundError" });
  const child = (childName, create, make) => {
    let found = children.get(childName);
    if (!found) {
      if (!create) throw missing();
      found = make(childName);
      children.set(childName, found);
    }
    return found;
  };
  return {
    kind: "directory",
    name,
    children,
    async *entries() { yield* [...children]; },
    async getDirectoryHandle(childName, { create } = {}) { return child(childName, create, directory); },
    async getFileHandle(childName, { create } = {}) { return child(childName, create, file); },
    async removeEntry(childName) { if (!children.delete(childName)) throw missing(); },
  };
}

function file(name) {
  const handle = {
    kind: "file",
    name,
    data: new Blob([]),
    async getFile() { return handle.data; },
    async createWritable() {
      let data = null;
      return { async write(value) { data = value; }, async close() { handle.data = data; } };
    },
  };
  return handle;
}

const project = (createdAt, album, title = "Song") => ({ createdAt, meta: { title, artist: "Band", album } });

async function filesFor(record, extra = []) {
  return [
    { name: "notes.chart", data: new Blob([record.meta.album]) },
    ...extra.map((name) => ({ name, data: new Blob([name]) })),
    { name: "song.ini", data: new Blob([buildSongIni(record.meta)]) },
    { name: "autochart.json", data: new Blob([await buildProjectFile(record, { chartText: "" })]) },
  ];
}

const root = directory("Songs");
const base = "Band - Song (Autochart)";
const save = async (record, extra) => writeSongFolder(root, record, base, await filesFor(record, extra));
const albums = async () => Object.fromEntries(await Promise.all([...root.children].map(async ([name, dir]) => {
  const chart = dir.children.get("notes.chart");
  return [name, chart ? await chart.data.text() : null];
})));

const studio = project(1, "Studio");
const live = project(2, "Live 1999");

// Two at once, then each again.
assert.deepEqual(await Promise.all([save(studio, ["album.png"]), save(live)]), [base, `${base} (2)`]);
root.children.get(base).children.set("highway.png", file("highway.png"));
assert.deepEqual([await save(live), await save(studio)], [`${base} (2)`, base]);
assert.deepEqual(await albums(), { [base]: "Studio", [`${base} (2)`]: "Live 1999" });
assert.deepEqual([...root.children.get(base).children.keys()].sort(), ["autochart.json", "highway.png", "notes.chart", "song.ini"],
  "the old cover goes, the added file stays");

// A gap, an edited album and a reopened project.
const third = project(3, "Third");
assert.equal(await save(third), `${base} (3)`);
root.children.delete(`${base} (2)`);
assert.equal(await save({ ...third, meta: { ...third.meta, album: "Third, remastered" } }), `${base} (3)`);
assert.equal(await save(project(3, "Third again")), `${base} (3)`);
assert.equal(await save(live), `${base} (2)`);

// Without autochart.json, the name, artist and album have to match.
root.children.get(base).children.delete("autochart.json");
assert.equal(await save(project(9, "Another")), `${base} (4)`);
assert.equal(await save(studio), base);

// A damaged autochart.json is no one's, even with every detail alike.
root.children.clear();
await save(studio);
root.children.get(base).children.get("autochart.json").data = new Blob(["{cut"]);
assert.equal(await save(project(7, "Studio")), `${base} (2)`);

// A folder Autochart didn't make is left alone; an empty one is used.
root.children.clear();
const theirs = await root.getDirectoryHandle(base.toUpperCase(), { create: true });
theirs.children.set("song.ini", file("song.ini"));
assert.equal(await save(studio), `${base} (2)`);
assert.deepEqual([...theirs.children.keys()], ["song.ini"]);
root.children.clear();
await root.getDirectoryHandle(base, { create: true });
assert.equal(await save(studio), base);

// Long names keep their number.
const long = "x".repeat(120);
const named = async (record) => writeSongFolder(root, record, long, await filesFor(record));
assert.equal(await named(studio), long);
assert.equal(await named(live), `${"x".repeat(116)} (2)`);
assert.equal(await named(live), `${"x".repeat(116)} (2)`);

// A folder that comes back decomposed (a Mac's disk) is still the same name,
// and is returned as it is on disk.
const nfc = "Beyoncé - Halo (Autochart)".normalize("NFC");
const nfd = nfc.normalize("NFD");
assert.notEqual(nfc, nfd);
const pick = (entries, own, taken) => pickExportName({
  entries, taken, nameFors: [(n) => numberedName(nfc, n)], isOwn: (name) => own.includes(name),
});
assert.deepEqual(await pick([nfd], []), { name: `${nfc} (2)`, own: false }, "the other project's folder isn't free");
assert.deepEqual(await pick([nfd], [nfd]), { name: nfd, own: true });
assert.deepEqual(await pick([nfd, `${nfd} (2)`], [`${nfd} (2)`]), { name: `${nfd} (2)`, own: true }, "numbered");
assert.deepEqual(await pick([nfd], [nfd], new Set([nfc.toLowerCase()])), { name: `${nfc} (2)`, own: false }, "taken");

root.children.clear();
const halo = (createdAt, album) => ({ createdAt, meta: { title: "Halo", artist: "Beyoncé".normalize("NFC"), album } });
const saveHalo = async (record) => writeSongFolder(root, record, nfc, await filesFor(record));
await saveHalo(halo(1, "First"));
const decomposed = root.children.get(nfc);
root.children.clear();
root.children.set(nfd, decomposed);
assert.equal(await saveHalo(halo(2, "Second")), `${nfc} (2)`);
assert.equal(await decomposed.children.get("notes.chart").data.text(), "First", "not written over");
assert.equal(await saveHalo(halo(1, "First again")), nfd, "its own, as it is on disk");
assert.deepEqual([...root.children.keys()], [nfd, `${nfc} (2)`]);

// The cut never splits a character in two.
assert.equal(await writeSongFolder(root, studio, `${"a".repeat(115)}🎸bcd`, await filesFor(studio)), `${"a".repeat(115)}🎸bcd`);
assert.equal(await writeSongFolder(root, live, `${"a".repeat(115)}🎸bcd`, await filesFor(live)), `${"a".repeat(115)} (2)`);

console.log("web songs folder checks passed");
