#!/usr/bin/env node
// Windows playback/save lock regressions: paused media reads must hold no open
// handle, saves must not see a 404 in the folder-swap gap, paused reads resume
// across save (including copy fallback) with exact bytes, replacement without
// our copy lineage is still rejected, and transient Windows EPERM/EBUSY/EACCES
// failures retry only on Windows with identity revalidation and bounded waits.
"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fsp = require("node:fs/promises");
const fsSync = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const libraryStore = require("../electron/libraryStore.cjs");
const { createMediaAssetResponse, createMediaProtocolHandler, mediaAssetUrl } = require("../electron/mediaProtocol.cjs");
const { retryWindowsTransient } = require("../electron/windowsFs.cjs");

const CHART = [
  "[Song]", "{", "  Resolution = 192", "}",
  "[SyncTrack]", "{", "  0 = B 120000", "}",
  "[ExpertSingle]", "{", "  0 = N 0 0", "}", "",
].join("\n");

function bytesFor(size) {
  const out = Buffer.allocUnsafe(size);
  let seed = 0x12345678;
  for (let i = 0; i < size; i += 1) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    out[i] = seed & 0xff;
  }
  return out;
}

async function openFdsFor(assetPath) {
  if (process.platform !== "linux") return [];
  const entries = await fsp.readdir("/proc/self/fd");
  const matched = [];
  for (const fd of entries) {
    try {
      const target = await fsp.readlink(path.join("/proc/self/fd", fd));
      if (path.resolve(target) === path.resolve(assetPath)) matched.push(fd);
    } catch {
      /* closed meanwhile */
    }
  }
  return matched;
}

async function readChunk(reader) {
  const { done, value } = await reader.read();
  assert.equal(done, false, "expected a media chunk");
  return Buffer.from(value);
}

async function readRest(reader) {
  const chunks = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

async function saveProject(context, id, audioBuffer, title = "Lock test") {
  return libraryStore.saveSong(context, {
    record: {
      id,
      meta: { title, artist: "Harness" },
      chart: { text: CHART },
      assets: {},
    },
    assets: {
      audio: { name: "audio.wav", mime: "audio/wav", data: audioBuffer },
    },
  });
}

async function handlerFor(context, options = {}) {
  return createMediaProtocolHandler({
    getSource: (projectId, fileName) => libraryStore.getMediaAssetSource(context, projectId, fileName),
    serveSource: (source, request) => createMediaAssetResponse(source, request, options),
  });
}

async function main() {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "autochart-windows-locks-"));
  const originalRename = fsp.rename;
  const originalLink = fsp.link;
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
  try {
    const projectsFolder = path.join(root, "projects");
    const context = { userDataPath: path.join(root, "user-data"), projectsFolder };
    const audioBytes = bytesFor(2 * 1024 * 1024 + 123);
    const saved = await saveProject(context, "lock-project", audioBytes);
    const assetPath = path.join(projectsFolder, saved.id, saved.assets.audio);
    const url = mediaAssetUrl(saved.id, saved.assets.audio, "rev");
    const handler = await handlerFor(context, { chunkBytes: 128 * 1024 });

    // --- paused read holds no handle; real save swaps and the read resumes exactly ---
    let response = await handler(new Request(url, { headers: { Range: "bytes=0-" } }));
    assert.equal(response.status, 206);
    assert.equal(response.headers.get("content-range"), `bytes 0-${audioBytes.length - 1}/${audioBytes.length}`);
    const reader = response.body.getReader();
    const first = await readChunk(reader);
    assert.deepEqual(first, audioBytes.subarray(0, first.length));
    assert.deepEqual(await openFdsFor(assetPath), [], "paused media response kept a file handle open");

    const beforeSaveInode = (await fsp.lstat(assetPath)).ino;
    await libraryStore.patchSong(context, {
      record: { id: saved.id, meta: { title: "Saved while paused" } },
      assets: {},
    });
    const rest = await readRest(reader);
    assert.deepEqual(Buffer.concat([first, rest]), audioBytes, "paused read did not resume exact bytes across save");
    assert.equal((await libraryStore.getSong(context, saved.id)).meta.title, "Saved while paused");

    // --- copy fallback (no hard links) changes the inode; our recorded lineage keeps playback going ---
    fsp.link = async (source, target) => {
      const error = new Error("links unsupported");
      error.code = "ENOTSUP";
      throw error;
    };
    try {
      response = await handler(new Request(url, { headers: { Range: "bytes=0-" } }));
      const copyReader = response.body.getReader();
      const copyFirst = await readChunk(copyReader);
      assert.deepEqual(copyFirst, audioBytes.subarray(0, copyFirst.length));
      assert.deepEqual(await openFdsFor(assetPath), [], "paused read held a handle before copy-fallback save");
      await libraryStore.patchSong(context, {
        record: { id: saved.id, meta: { title: "Copy fallback save" } },
        assets: {},
      });
      const afterCopyInode = (await fsp.lstat(assetPath)).ino;
      assert.notEqual(afterCopyInode, beforeSaveInode, "copy fallback should change the media inode");
      const copyRest = await readRest(copyReader);
      assert.deepEqual(Buffer.concat([copyFirst, copyRest]), audioBytes, "paused read lost bytes across copy-fallback save");
    } finally {
      fsp.link = originalLink;
    }

    // --- an unrelated replacement is still rejected ---
    response = await handler(new Request(url, { headers: { Range: "bytes=0-" } }));
    const replacedReader = response.body.getReader();
    await readChunk(replacedReader);
    await fsp.unlink(assetPath);
    await fsp.writeFile(assetPath, Buffer.alloc(audioBytes.length, 0x5a));
    await assert.rejects(replacedReader.read(), /changed before it could be streamed/);
    // Restore the original bytes for the remaining checks.
    await fsp.unlink(assetPath);
    await fsp.writeFile(assetPath, audioBytes);
    await libraryStore.patchSong(context, { record: { id: saved.id, meta: { title: "Restored" } }, assets: {} });

    // --- the project barrier keeps lookups/opens out of the swap gap ---
    let releasePromotion;
    let reachedPromotion;
    const atPromotion = new Promise((resolve) => { reachedPromotion = resolve; });
    const holdPromotion = new Promise((resolve) => { releasePromotion = resolve; });
    const pendingSave = libraryStore.saveSong(context, {
      record: await libraryStore.getSong(context, saved.id),
      assets: {},
    }, {
      beforeStagePromote: async () => {
        reachedPromotion();
        await holdPromotion;
      },
    });
    await atPromotion;
    let lookupSettled = false;
    let requestSettled = false;
    const pendingLookup = libraryStore.getMediaAssetSource(context, saved.id, saved.assets.audio, "audio")
      .then((source) => { lookupSettled = true; return source; });
    const pendingRequest = handler(new Request(url, { headers: { Range: "bytes=0-3" } }))
      .then((res) => { requestSettled = true; return res; });
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(lookupSettled, false, "asset lookup ran during the folder swap gap");
    assert.equal(requestSettled, false, "media request served during the folder swap gap");
    releasePromotion();
    await pendingSave;
    const [lookupSource, pendingResponse] = await Promise.all([pendingLookup, pendingRequest]);
    assert.ok(lookupSource.path);
    assert.equal(pendingResponse.status, 206);
    assert.deepEqual(Buffer.from(await pendingResponse.arrayBuffer()), audioBytes.subarray(0, 4));

    // --- HEAD and cancel still close everything ---
    response = await handler(new Request(url, { method: "HEAD" }));
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "");
    assert.deepEqual(await openFdsFor(assetPath), []);
    response = await handler(new Request(url, { headers: { Range: "bytes=10-20" } }));
    const cancelReader = response.body.getReader();
    const compressed = await readChunk(cancelReader);
    assert.deepEqual(compressed, audioBytes.subarray(10, 10 + compressed.length));
    await cancelReader.cancel();
    assert.deepEqual(await openFdsFor(assetPath), []);

    const aborted = new AbortController();
    aborted.abort();
    response = await handler(new Request(url, { signal: aborted.signal }));
    await assert.rejects(response.body.getReader().read(), /aborted/i);
    assert.deepEqual(await openFdsFor(assetPath), []);
    const abortLater = new AbortController();
    // Node only passes an abort on while the Request itself is alive, so hold it
    // until the read is checked.
    const abortRequest = new Request(url, { signal: abortLater.signal });
    response = await handler(abortRequest);
    const abortReader = response.body.getReader();
    await readChunk(abortReader);
    abortLater.abort();
    await assert.rejects(abortReader.read(), /aborted/i);
    assert.equal(abortRequest.signal.aborted, true);
    assert.deepEqual(await openFdsFor(assetPath), []);

    // --- Windows retry helper: bounded, verify-after-wait, original error preserved ---
    {
      const events = [];
      let attempts = 0;
      const result = await retryWindowsTransient(async () => {
        attempts += 1;
        events.push(`attempt:${attempts}`);
        if (attempts < 3) {
          const error = new Error("busy");
          error.code = "EPERM";
          throw error;
        }
        return "ok";
      }, {
        platform: "win32",
        delays: [10, 20],
        sleep: async (ms) => { events.push(`sleep:${ms}`); },
        verify: async () => { events.push(`verify:${attempts}`); },
      });
      assert.equal(result, "ok");
      assert.deepEqual(events, ["attempt:1", "sleep:10", "verify:1", "attempt:2", "sleep:20", "verify:2", "attempt:3"]);

      let nonWindowsAttempts = 0;
      await assert.rejects(retryWindowsTransient(async () => {
        nonWindowsAttempts += 1;
        const error = new Error("denied");
        error.code = "EACCES";
        throw error;
      }, { platform: "linux", delays: [0], sleep: async () => {} }), /denied/);
      assert.equal(nonWindowsAttempts, 1, "non-Windows errors were retried");

      const original = Object.assign(new Error("locked"), { code: "EBUSY" });
      let persistentAttempts = 0;
      await assert.rejects(retryWindowsTransient(async () => {
        persistentAttempts += 1;
        throw original;
      }, { platform: "win32", delays: [0, 0], sleep: async () => {} }), (error) => error === original);
      assert.equal(persistentAttempts, 3, "retry attempts were not bounded");

      let verifyAttempts = 0;
      const first = Object.assign(new Error("locked"), { code: "EPERM" });
      await assert.rejects(retryWindowsTransient(async () => { throw first; }, {
        platform: "win32",
        delays: [0],
        sleep: async () => {},
        verify: async () => {
          verifyAttempts += 1;
          throw new Error("identity changed");
        },
      }), (error) => /identity changed/.test(error.message) && error.cause === first);
      assert.equal(verifyAttempts, 1);
    }

    // --- Windows-only save retry and revalidation around the folder swap ---
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      const originalSave = await libraryStore.getSong(context, saved.id);
      const stageRename = fsp.rename;
      let transientFailures = 2;
      let stageAttempts = 0;
      let sawBackupGap = false;
      fsp.rename = async (from, to) => {
        if (String(from).includes(".autochart-stage-") && path.basename(String(to)) === saved.id) {
          stageAttempts += 1;
          sawBackupGap = !(await fsp.lstat(path.join(projectsFolder, saved.id)).catch(() => null));
          if (transientFailures > 0) {
            transientFailures -= 1;
            const error = new Error("transient share lock");
            error.code = "EPERM";
            throw error;
          }
        }
        return stageRename(from, to);
      };
      try {
        await libraryStore.saveSong(context, {
          record: { ...originalSave, meta: { title: "Retried save" } },
          assets: {},
        });
      } finally {
        fsp.rename = stageRename;
      }
      assert.equal(stageAttempts, 3, "save did not retry the transient Windows rename failure");
      assert.equal(sawBackupGap, true);
      assert.equal((await libraryStore.getSong(context, saved.id)).meta.title, "Retried save");

      // Persistent EPERM keeps the original code and rolls the prior project back.
      const beforeFailure = await libraryStore.getSong(context, saved.id);
      let persistentRenameAttempts = 0;
      fsp.rename = async (from, to) => {
        if (String(from).includes(".autochart-stage-") && path.basename(String(to)) === saved.id) {
          persistentRenameAttempts += 1;
          const error = new Error("persistent lock");
          error.code = "EPERM";
          throw error;
        }
        return stageRename(from, to);
      };
      try {
        await assert.rejects(libraryStore.saveSong(context, {
          record: { ...beforeFailure, meta: { title: "Must not commit" } },
          assets: {},
        }), (error) => error?.code === "EPERM" && /persistent lock/.test(error.message) && !/could not be restored/.test(error.message));
      } finally {
        fsp.rename = stageRename;
      }
      assert.ok(persistentRenameAttempts > 1, "persistent failure was not bounded-retried");
      assert.equal((await libraryStore.getSong(context, saved.id)).meta.title, "Retried save");
      const leftovers = (await fsp.readdir(projectsFolder)).filter((name) => name.startsWith(`.${saved.id}.autochart-`));
      assert.deepEqual(leftovers, [], "retry/rollback leaked work directories");

      // Recovery retries a transient Windows rename and still restores the backup.
      const recoveryContext = { userDataPath: path.join(root, "recovery-user-data"), projectsFolder: path.join(root, "recovery-projects") };
      await fsp.mkdir(recoveryContext.projectsFolder, { recursive: true });
      await libraryStore.saveSong(recoveryContext, {
        record: { id: "recovered", meta: { title: "Recovered" }, chart: { text: CHART }, assets: {} },
        assets: {},
      });
      const deadPid = Number(require("node:child_process").spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }).stdout);
      assert.ok(deadPid > 0 && deadPid !== process.pid);
      const backupName = `.recovered.autochart-backup-${deadPid}-${crypto.randomUUID()}`;
      await fsp.rename(path.join(recoveryContext.projectsFolder, "recovered"), path.join(recoveryContext.projectsFolder, backupName));
      let recoveryAttempts = 0;
      fsp.rename = async (from, to) => {
        if (path.basename(String(from)) === backupName && path.basename(String(to)) === "recovered") {
          recoveryAttempts += 1;
          if (recoveryAttempts === 1) {
            const error = new Error("transient recovery lock");
            error.code = "EBUSY";
            throw error;
          }
        }
        return stageRename(from, to);
      };
      try {
        const listed = await libraryStore.listSongSummaries(recoveryContext);
        assert.equal(listed.some((song) => song.id === "recovered"), true);
      } finally {
        fsp.rename = stageRename;
      }
      assert.equal(recoveryAttempts, 2, "recovery did not retry the transient Windows rename");
      assert.equal((await libraryStore.getSong(recoveryContext, "recovered")).meta.title, "Recovered");
    } finally {
      Object.defineProperty(process, "platform", platformDescriptor);
    }

    // --- 50 MiB range response paused after one read can be renamed on Windows ---
    const bigDir = path.join(projectsFolder, "big-project");
    await fsp.mkdir(bigDir, { recursive: true });
    const bigAudioPath = path.join(bigDir, "audio.wav");
    const handle = await fsp.open(bigAudioPath, "w");
    try { await handle.truncate(50 * 1024 * 1024); } finally { await handle.close(); }
    await fsp.writeFile(path.join(bigDir, "song.json"), JSON.stringify({
      schemaVersion: 2,
      id: "big-project",
      chart: { text: CHART },
      assets: { audio: "audio.wav" },
    }));
    const bigSource = await libraryStore.getMediaAssetSource(context, "big-project", "audio.wav", "audio");
    const bigResponse = await createMediaAssetResponse(bigSource, new Request(`autochart-media://asset/?project=big-project&file=audio.wav`, {
      headers: { Range: "bytes=0-" },
    }));
    const bigReader = bigResponse.body.getReader();
    await readChunk(bigReader);
    assert.deepEqual(await openFdsFor(bigAudioPath), [], "50 MiB paused range read kept a handle open");
    const backupDir = path.join(projectsFolder, `.${"big-project"}.autochart-backup-test`);
    await fsp.rename(bigDir, backupDir);
    await fsp.rename(backupDir, bigDir);
    await bigReader.cancel();

    console.log("windows media locks: paused reads hold no handle, save/swap barrier keeps lookups whole, paused exact bytes resume across save and copy fallback, replacements are rejected, transient Windows retries revalidate and preserve errors");
  } finally {
    fsp.rename = originalRename;
    fsp.link = originalLink;
    Object.defineProperty(process, "platform", platformDescriptor);
    await fsp.rm(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
