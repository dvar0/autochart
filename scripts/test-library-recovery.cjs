"use strict";

// A save interrupted between its two folder moves: the project left only in
// its backup comes back on the first listing, and stages left by a process
// that's gone are removed. Folders of a running process, links, and a backup
// whose project is still there are left alone.

const assert = require("assert/strict");
const { spawnSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const libraryStore = require("../electron/libraryStore.cjs");

const CHART = [
  "[Song]", "{", "  Resolution = 192", "}",
  "[SyncTrack]", "{", "  0 = B 120000", "}",
  "[ExpertSingle]", "{", "  0 = N 0 0", "}", "",
].join("\n");

// The pid of a process that has exited.
function deadPid() {
  const child = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  return Number(child.stdout);
}

function workName(id, label, pid) {
  return `.${id}.autochart-${label}-${pid}-${crypto.randomUUID()}`;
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

async function saveProject(context, id, title) {
  return libraryStore.saveSong(context, {
    record: { id, meta: { title }, chart: { text: CHART }, assets: {} },
    assets: {},
  });
}

async function main() {
  const base = process.env.LIBRARY_RECOVERY_TMP || os.tmpdir();
  await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(base, "autochart-library-recovery-"));
  try {
    const projectsFolder = path.join(root, "projects");
    const outside = path.join(root, "outside");
    await fs.mkdir(projectsFolder);
    await fs.mkdir(outside);
    const context = { userDataPath: path.join(root, "user-data"), projectsFolder };

    await saveProject(context, "stranded", "Stranded");
    await saveProject(context, "kept", "Kept");
    const gone = deadPid();
    assert.ok(gone > 0 && gone !== process.pid);

    // The app died after moving "stranded" to its backup, before the stage
    // moved in.
    const strandedBackup = path.join(projectsFolder, workName("stranded", "backup", gone));
    await fs.rename(path.join(projectsFolder, "stranded"), strandedBackup);
    const strandedStage = path.join(projectsFolder, workName("stranded", "stage", gone));
    await fs.mkdir(strandedStage);
    await fs.writeFile(path.join(strandedStage, "song.json"), "{}");
    // A backup whose project is in place stays (its own cleanup keeps it).
    const keptBackup = path.join(projectsFolder, workName("kept", "backup", gone));
    await fs.mkdir(keptBackup);
    // This process's own work folders belong to a save that may be running.
    const liveStage = path.join(projectsFolder, workName("kept", "stage", process.pid));
    await fs.mkdir(liveStage);
    // A link named like a backup is never followed or moved.
    await fs.writeFile(path.join(outside, "song.json"), "{}");
    const linkBackup = path.join(projectsFolder, workName("linked", "backup", gone));
    await fs.symlink(outside, linkBackup, "dir");
    const linkStage = path.join(projectsFolder, workName("linked", "stage", gone));
    await fs.symlink(outside, linkStage, "dir");

    const listed = await libraryStore.listSongSummaries(context);
    assert.deepEqual(listed.map((song) => song.id).sort(), ["kept", "stranded"], "the stranded project is listed again");
    assert.equal((await libraryStore.getSong(context, "stranded")).meta.title, "Stranded");
    assert.equal(await exists(strandedBackup), false, "the backup was moved back");
    assert.equal(await exists(strandedStage), false, "a dead process's stage is removed");
    assert.equal(await exists(keptBackup), true, "a backup whose project exists is kept");
    assert.equal(await exists(liveStage), true, "a running process's stage is kept");
    assert.equal((await fs.lstat(linkBackup)).isSymbolicLink(), true, "a linked backup is left alone");
    assert.equal((await fs.lstat(linkStage)).isSymbolicLink(), true, "a linked stage is left alone");
    assert.equal(await exists(path.join(projectsFolder, "linked")), false, "a link is never moved into place");
    assert.equal(await exists(path.join(outside, "song.json")), true, "nothing outside the projects folder is touched");

    // A save after recovery works on the restored project.
    await libraryStore.patchSong(context, { record: { id: "stranded", meta: { title: "Stranded again" } }, assets: {} });
    await libraryStore.waitForProjectWrites();
    assert.equal((await libraryStore.getSong(context, "stranded")).meta.title, "Stranded again");
    assert.deepEqual((await libraryStore.listSongs(context)).map((song) => song.id).sort(), ["kept", "stranded"]);

    console.log("Library recovery harness passed.");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
