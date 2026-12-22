#!/usr/bin/env node
// Windows Controlled folder access (ransomware protection) regressions:
// the win32 LocalAppData projects default with existing-install preservation,
// the write probe, protected-folder matching (case-insensitive, nested), the
// Defender registry reading (0/1/2/missing, policy precedence), the startup
// fallback (copy + setting switch + one-time notice, originals untouched,
// nothing when the probe passes or off Windows), the notice record round
// trip, and the EPERM-to-message error mapping.
"use strict";

const assert = require("node:assert/strict");
const fsp = require("node:fs/promises");
const fsSync = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const folderAccess = require("../electron/folderAccess.cjs");
const { ffmpegOutput } = require("../electron/ffmpegOutput.cjs");
const settingsStore = require("../electron/settingsStore.cjs");
const { createHostContext } = require("../electron/hostContext.cjs");

const REG_DWORD = (value) =>
  `\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows Defender\\Windows Defender Exploit Guard\\Controlled Folder Access\r\n    EnableControlledFolderAccess    REG_DWORD    0x${value}\r\n\r\n`;

async function makeTempDir(prefix) {
  return fsp.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function writeFile(filePath, content) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await fsp.writeFile(filePath, content);
}

// --- Part 1: the win32 default and existing-install preservation ---

async function testDefaults(root) {
  const documents = path.join(root, "documents");
  const localAppData = path.join(root, "local-app-data");
  const userData = path.join(root, "user-data");
  const home = path.join(root, "home");
  await fsp.mkdir(documents, { recursive: true });
  await fsp.mkdir(localAppData, { recursive: true });
  await fsp.mkdir(userData, { recursive: true });
  await fsp.mkdir(home, { recursive: true });

  const makeContext = (platform) => createHostContext({
    userDataPath: userData,
    documentsPath: documents,
    homePath: home,
    appDataPath: path.join(root, "roaming"),
    localAppDataPath: localAppData,
    platform,
  });

  // Fresh install on Windows: the default lives in LocalAppData.
  const fresh = makeContext("win32");
  assert.equal(
    fresh.resolveDefaultSettings().projectsFolder,
    path.join(localAppData, "Autochart", "Projects"),
    "win32 default projects folder is not the LocalAppData one"
  );
  assert.equal(
    fresh.localProjectsFolder(),
    path.join(localAppData, "Autochart", "Projects"),
    "localProjectsFolder disagrees with the default"
  );

  // macOS and Linux keep the Documents default.
  for (const platform of ["darwin", "linux"]) {
    assert.equal(
      makeContext(platform).resolveDefaultSettings().projectsFolder,
      path.join(documents, "Autochart", "Projects"),
      `${platform} default projects folder changed`
    );
  }

  // Existing install: the old Documents folder still holds projects, so it
  // stays the default for a settings file that never saved a projectsFolder.
  const legacy = path.join(documents, "Autochart", "Projects");
  await writeFile(path.join(legacy, "song-one", "song.json"), "{}\n");
  const existing = makeContext("win32");
  assert.equal(
    existing.resolveDefaultSettings().projectsFolder,
    legacy,
    "existing install lost its Documents projects folder default"
  );

  await writeFile(path.join(userData, "settings.json"), JSON.stringify({ theme: "dark" }));
  const read = await existing.readSettings();
  assert.equal(read.projectsFolder, legacy, "settings file without projectsFolder did not keep the Documents folder");
  assert.equal(read.theme, "dark");

  // Any settings write pins the preserved folder into the file.
  await existing.updateSettings({ checkForUpdates: false });
  const persisted = JSON.parse(await fsp.readFile(path.join(userData, "settings.json"), "utf8"));
  assert.equal(persisted.projectsFolder, legacy, "settings write did not pin the preserved projects folder");

  // A saved projectsFolder always wins over any default.
  await writeFile(path.join(userData, "settings.json"), JSON.stringify({ projectsFolder: path.join(root, "custom") }));
  const saved = await makeContext("win32").readSettings();
  assert.equal(saved.projectsFolder, path.join(root, "custom"), "saved projectsFolder was overridden");

  // An empty Documents Autochart folder (no projects) does not preserve.
  await fsp.rm(path.join(legacy, "song-one"), { recursive: true, force: true });
  const emptied = makeContext("win32");
  assert.equal(
    emptied.resolveDefaultSettings().projectsFolder,
    path.join(localAppData, "Autochart", "Projects"),
    "empty Documents folder still counted as an existing library"
  );
}

// --- probeWritable ---

async function testProbe(root) {
  const folder = path.join(root, "probe");
  await fsp.mkdir(folder, { recursive: true });
  const ok = await folderAccess.probeWritable(folder);
  assert.deepEqual(ok, { ok: true, code: "" }, "probe failed on a writable folder");
  assert.deepEqual(await fsp.readdir(folder), [], "probe left files behind");

  // A folder that doesn't exist yet is probed in its nearest existing parent,
  // and the probe never creates folders (a recursive mkdir hangs under the block).
  const missing = path.join(folder, "not", "yet");
  assert.deepEqual(await folderAccess.probeWritable(missing), { ok: true, code: "" }, "probe of a missing folder failed");
  assert.equal(fsSync.existsSync(path.join(folder, "not")), false, "probe created folders");
  assert.deepEqual(await fsp.readdir(folder), [], "probe left files in the parent");

  const fakeFs = (writeError) => ({
    stat: async () => ({ isDirectory: () => true }),
    mkdir: async () => { throw new Error("probe must not mkdir"); },
    writeFile: async () => { throw Object.assign(new Error("denied"), { code: writeError }); },
    rm: async () => {},
  });
  for (const code of ["EPERM", "EACCES", "ENOENT"]) {
    assert.deepEqual(await folderAccess.probeWritable(folder, { fs: fakeFs(code) }), { ok: false, code }, `probe did not report ${code}`);
  }

  // A write that never returns gives up instead of holding up startup.
  const hung = await folderAccess.probeWritable(folder, {
    timeoutMs: 20,
    fs: { ...fakeFs("EPERM"), writeFile: () => new Promise(() => {}) },
  });
  assert.deepEqual(hung, { ok: false, code: "ETIMEDOUT" }, "hung probe did not time out");

  assert.deepEqual(await folderAccess.probeWritable(""), { ok: false, code: "" }, "empty folder probe");
}

// --- protected-folder matching ---

function testProtectedFolders(root) {
  const documents = path.join(root, "User", "Documents");
  const pictures = path.join(root, "User", "Pictures");
  const getPath = (name) => {
    if (name === "documents") return documents;
    if (name === "pictures") return pictures;
    throw new Error(`unknown path name ${name}`); // like Electron's app.getPath
  };
  const win = { platform: "win32", getPath };

  assert.equal(folderAccess.isProtectedFolder(path.join(documents, "Autochart", "Projects"), win), true, "nested Documents folder not protected");
  assert.equal(folderAccess.isProtectedFolder(documents, win), true, "the Documents root itself not protected");
  assert.equal(folderAccess.isProtectedFolder(path.join(pictures, "x"), win), true, "Pictures not protected");
  // Case-insensitive on Windows.
  assert.equal(
    folderAccess.isProtectedFolder(documents.toLowerCase() + path.sep + "autochart", win),
    true,
    "case-insensitive match failed"
  );
  assert.equal(
    folderAccess.isProtectedFolder(documents.toUpperCase(), win),
    true,
    "case-insensitive root match failed"
  );
  // A sibling whose name only shares the prefix is not inside.
  assert.equal(folderAccess.isProtectedFolder(documents + "2" + path.sep + "x", win), false, "prefix sibling counted as protected");
  assert.equal(folderAccess.isProtectedFolder(path.join(root, "User", "Other"), win), false, "unrelated folder counted as protected");
  assert.equal(folderAccess.isProtectedFolder("", win), false, "empty folder counted as protected");

  // Off Windows nothing is protected: Controlled folder access is Windows-only.
  const linux = { platform: "linux", getPath };
  assert.equal(folderAccess.isProtectedFolder(path.join(documents, "x"), linux), false, "linux folder counted as protected");
  assert.equal(
    folderAccess.isProtectedFolder(documents.toLowerCase() + path.sep + "x", { platform: "linux", getPath: () => documents.toLowerCase() }),
    false,
    "linux folder counted as protected"
  );

  assert.equal(folderAccess.protectedFolderRoot(path.join(documents, "a"), win), path.resolve(documents), "protectedFolderRoot mismatch");
  assert.equal(folderAccess.protectedFolderRoot(path.join(root, "nope"), win), "", "protectedFolderRoot matched an outsider");
}

// --- registry reading ---

async function testRegistry() {
  const on = await folderAccess.isControlledFolderAccessOn({
    platform: "win32",
    regQuery: async () => REG_DWORD("1"),
  });
  assert.equal(on, true, "value 1 did not read as on");

  for (const [hex, expected] of [["0", false], ["2", false]]) {
    const value = await folderAccess.isControlledFolderAccessOn({
      platform: "win32",
      regQuery: async () => REG_DWORD(hex),
    });
    assert.equal(value, expected, `value ${hex} read wrong`);
  }

  const missing = await folderAccess.isControlledFolderAccessOn({
    platform: "win32",
    regQuery: async () => { throw new Error("reg exited 1"); },
  });
  assert.equal(missing, null, "unreadable registry did not read as null");

  const garbage = await folderAccess.isControlledFolderAccessOn({
    platform: "win32",
    regQuery: async () => "not reg output at all",
  });
  assert.equal(garbage, null, "garbage registry output did not read as null");

  // The policy key wins over the local key.
  const calls = [];
  const policyWins = await folderAccess.isControlledFolderAccessOn({
    platform: "win32",
    regQuery: async (keyPath) => {
      calls.push(keyPath);
      return keyPath.includes("Policies") ? REG_DWORD("1") : REG_DWORD("0");
    },
  });
  assert.equal(policyWins, true, "policy key did not win");
  assert.equal(calls.length, 1, "local key was read despite a policy value");

  const policyMissing = await folderAccess.isControlledFolderAccessOn({
    platform: "win32",
    regQuery: async (keyPath) => {
      if (keyPath.includes("Policies")) throw new Error("missing");
      return REG_DWORD("1");
    },
  });
  assert.equal(policyMissing, true, "local key not read when the policy key is missing");

  let asked = false;
  const offWindows = await folderAccess.isControlledFolderAccessOn({
    platform: "linux",
    regQuery: async () => { asked = true; return REG_DWORD("1"); },
  });
  assert.equal(offWindows, null, "non-Windows read did not stay null");
  assert.equal(asked, false, "registry was queried off Windows");

  assert.equal(folderAccess.parseRegDword(REG_DWORD("2")), 2, "parseRegDword misread a value");
  assert.equal(folderAccess.parseRegDword("no match here"), null, "parseRegDword matched garbage");
}

// --- startup fallback ---

async function testRecovery(root) {
  const documents = path.join(root, "Documents");
  const from = path.join(documents, "Autochart", "Projects");
  const to = path.join(root, "LocalAppData", "Autochart", "Projects");
  await writeFile(path.join(from, "alpha", "song.json"), "{\"id\":\"alpha\"}\n");
  await writeFile(path.join(from, "alpha", "notes.chart"), "[Song]\n");
  await writeFile(path.join(from, "beta", "song.json"), "{\"id\":\"beta\"}\n");

  const getPath = (name) => {
    if (name === "documents") return documents;
    throw new Error(`unknown path name ${name}`);
  };

  function harness(overrides = {}) {
    const calls = { saveSettings: [], writeNotice: [], copyProject: [], probe: [] };
    const options = {
      platform: "win32",
      settings: { projectsFolder: from },
      recoveryFolder: to,
      getPath,
      probe: async (folder) => {
        calls.probe.push(folder);
        return path.resolve(folder) === path.resolve(from)
          ? { ok: false, code: "EPERM" }
          : { ok: true, code: "" };
      },
      listProjectIds: async () => ["alpha", "beta"],
      copyProject: async (sourceDir, destDir) => {
        calls.copyProject.push(path.basename(sourceDir));
        await fsp.mkdir(destDir, { recursive: true });
        await fsp.cp(sourceDir, destDir, { recursive: true });
      },
      saveSettings: async (patch) => { calls.saveSettings.push(patch); },
      writeNotice: async (notice) => { calls.writeNotice.push(notice); },
      ...overrides,
    };
    return { calls, options };
  }

  // Blocked probe: copy, switch, notice; originals untouched.
  {
    const { calls, options } = harness();
    const result = await folderAccess.recoverBlockedProjectsFolder(options);
    assert.equal(result.switched, true, "blocked projects folder did not switch");
    assert.equal(result.from, from);
    assert.equal(result.to, to);
    assert.deepEqual(result.copied.sort(), ["alpha", "beta"]);
    assert.deepEqual(calls.saveSettings, [{ projectsFolder: to }], "setting was not switched to the LocalAppData folder");
    assert.equal(calls.writeNotice.length, 1, "no one-time notice was written");
    const notice = calls.writeNotice[0];
    assert.equal(notice.folder, to);
    assert.equal(notice.fromFolder, from);
    assert.equal(notice.place, "Documents", "notice place is not the protected folder name");
    assert.deepEqual(notice.failed, []);
    assert.equal(
      await fsp.readFile(path.join(to, "alpha", "notes.chart"), "utf8"),
      "[Song]\n",
      "project file did not survive the copy"
    );
    // Originals are left in place (deleting them is blocked too).
    assert.equal(await fsp.readFile(path.join(from, "alpha", "song.json"), "utf8"), "{\"id\":\"alpha\"}\n", "original was touched");
    assert.equal(await fsp.readFile(path.join(from, "beta", "song.json"), "utf8"), "{\"id\":\"beta\"}\n", "original was touched");
  }

  // Probe passes: nothing happens.
  {
    const { calls, options } = harness({ probe: async () => ({ ok: true, code: "" }) });
    const result = await folderAccess.recoverBlockedProjectsFolder(options);
    assert.equal(result.switched, false, "writable folder still switched");
    assert.equal(calls.saveSettings.length, 0);
    assert.equal(calls.writeNotice.length, 0);
    assert.equal(calls.copyProject.length, 0);
  }

  // Off Windows: nothing, and the probe is never run.
  {
    let probed = false;
    const { calls, options } = harness({
      platform: "linux",
      probe: async () => { probed = true; return { ok: false, code: "EPERM" }; },
    });
    const result = await folderAccess.recoverBlockedProjectsFolder(options);
    assert.equal(result.switched, false, "non-Windows run switched folders");
    assert.equal(probed, false, "probe ran off Windows");
    assert.equal(calls.saveSettings.length, 0);
  }

  // Not a protected folder: nothing.
  {
    const { calls, options } = harness({
      settings: { projectsFolder: path.join(root, "Elsewhere", "Projects") },
    });
    const result = await folderAccess.recoverBlockedProjectsFolder(options);
    assert.equal(result.switched, false, "unprotected folder switched");
    assert.equal(calls.saveSettings.length, 0);
  }

  // A non-blocking probe error (not EPERM/EACCES): nothing.
  {
    const { calls, options } = harness({ probe: async () => ({ ok: false, code: "ENOSPC" }) });
    const result = await folderAccess.recoverBlockedProjectsFolder(options);
    assert.equal(result.switched, false, "non-EPERM probe error switched folders");
    assert.equal(calls.saveSettings.length, 0);
  }

  // The target itself refuses writes: no switch.
  {
    const { calls, options } = harness({ probe: async () => ({ ok: false, code: "EPERM" }) });
    const result = await folderAccess.recoverBlockedProjectsFolder(options);
    assert.equal(result.switched, false, "switched to an unwritable target");
    assert.equal(calls.saveSettings.length, 0);
  }

  // One project's copy fails: the others still copy, the original stays, the
  // partial copy is removed, and the notice records the failure.
  {
    await fsp.rm(to, { recursive: true, force: true });
    const { calls, options } = harness({
      copyProject: async (sourceDir, destDir) => {
        calls.copyProject.push(path.basename(sourceDir));
        if (path.basename(sourceDir) === "beta") {
          await fsp.mkdir(destDir, { recursive: true });
          await writeFile(path.join(destDir, "partial.bin"), "x");
          throw Object.assign(new Error("denied"), { code: "EPERM" });
        }
        await fsp.mkdir(destDir, { recursive: true });
        await fsp.cp(sourceDir, destDir, { recursive: true });
      },
    });
    const result = await folderAccess.recoverBlockedProjectsFolder(options);
    assert.equal(result.switched, true, "one failed copy stopped the switch");
    assert.deepEqual(result.copied, ["alpha"]);
    assert.deepEqual(result.failed, ["beta"]);
    assert.deepEqual(calls.writeNotice[0].failed, ["beta"], "notice did not record the failed project");
    assert.equal(await fsp.readFile(path.join(from, "beta", "song.json"), "utf8"), "{\"id\":\"beta\"}\n", "failed project's original was touched");
    assert.equal(fsSync.existsSync(path.join(to, "beta")), false, "partial copy was left behind");
    assert.equal(fsSync.existsSync(path.join(to, "alpha", "song.json")), true, "successful copy missing");
    assert.deepEqual(fsSync.readdirSync(to).filter((name) => name.startsWith(".")), [], "staging copy left behind");
  }

  // A copy cut short by a quit (left under its staging name) is redone, not
  // taken as finished.
  {
    await fsp.mkdir(path.join(to, ".beta.autochart-copy"), { recursive: true });
    await writeFile(path.join(to, ".beta.autochart-copy", "partial.bin"), "x");
    const { options } = harness();
    const result = await folderAccess.recoverBlockedProjectsFolder(options);
    assert.deepEqual(result.copied, ["beta"], "interrupted copy was not redone");
    assert.equal(fsSync.existsSync(path.join(to, "beta", "partial.bin")), false, "stale partial file survived");
    assert.equal(fsSync.existsSync(path.join(to, ".beta.autochart-copy")), false, "staging folder left behind");
    await fsp.rm(path.join(to, "beta"), { recursive: true, force: true });
  }

  // A project already at the target is skipped, not overwritten.
  {
    await writeFile(path.join(to, "alpha", "song.json"), "{\"id\":\"alpha-new\"}\n");
    const { calls, options } = harness();
    const result = await folderAccess.recoverBlockedProjectsFolder(options);
    assert.equal(result.switched, true);
    assert.deepEqual(result.skipped, ["alpha"], "existing target project was not skipped");
    assert.deepEqual(result.copied, ["beta"]);
    assert.equal(
      await fsp.readFile(path.join(to, "alpha", "song.json"), "utf8"),
      "{\"id\":\"alpha-new\"}\n",
      "existing target project was overwritten"
    );
    assert.equal(calls.copyProject.includes("alpha"), false, "copy ran for a skipped project");
    await fsp.rm(to, { recursive: true, force: true });
  }
}

// --- the notice record through settingsStore ---

async function testNoticeRecord(root) {
  const userData = path.join(root, "notice-user-data");
  const defaults = { projectsFolder: path.join(root, "projects") };
  await fsp.mkdir(userData, { recursive: true });

  assert.equal((await settingsStore.readSettings(userData, defaults)).folderAccessNotice, undefined, "notice appeared from nowhere");
  await settingsStore.updateSettings(userData, { theme: "light", setupComplete: true }, defaults);

  await settingsStore.writeFolderAccessNotice(userData, {
    occurredAt: new Date().toISOString(),
    fromFolder: path.join(root, "Documents", "Autochart", "Projects"),
    folder: path.join(root, "LocalAppData", "Autochart", "Projects"),
    place: "Documents",
    copied: ["alpha"],
    failed: ["beta"],
    skipped: [],
  });

  const read = await settingsStore.readSettings(userData, defaults);
  assert.equal(read.folderAccessNotice.folder, path.join(root, "LocalAppData", "Autochart", "Projects"), "notice not attached to settings");
  assert.equal(read.folderAccessNotice.place, "Documents");
  assert.deepEqual(read.folderAccessNotice.failed, ["beta"]);
  // The rest of the settings still come through alongside the notice.
  assert.equal(read.theme, "light", "saved settings lost while a notice exists");
  assert.equal(read.setupComplete, true, "saved settings lost while a notice exists");
  assert.equal(read.projectsFolder, defaults.projectsFolder, "defaults lost while a notice exists");

  // The notice is read-only: a settings write never persists it, and the
  // renderer cannot set it.
  await settingsStore.updateSettings(userData, { theme: "dark" }, defaults);
  const persisted = JSON.parse(await fsp.readFile(path.join(userData, "settings.json"), "utf8"));
  assert.equal("folderAccessNotice" in persisted, false, "notice leaked into settings.json");
  assert.throws(
    () => settingsStore.assertRendererSettingsPatch({ folderAccessNotice: {} }),
    /can only be changed by Autochart/,
    "renderer can write the notice key"
  );

  const dismissed = await settingsStore.dismissFolderAccessNotice(userData, defaults);
  assert.equal(dismissed.folderAccessNotice, undefined, "notice survived dismissal");
  assert.equal(fsSync.existsSync(path.join(userData, settingsStore.FOLDER_ACCESS_NOTICE_NAME)), false, "notice file not removed");
}

// --- the EPERM-to-message mapping ---

async function testErrorMapping(root) {
  const documents = path.join(root, "Documents");
  const getPath = (name) => {
    if (name === "documents") return documents;
    throw new Error(`unknown path name ${name}`);
  };
  const blocked = () => Object.assign(new Error("EPERM: operation not permitted, open 'x'"), { code: "EPERM" });

  // Protected target on Windows: marked.
  const marked = await folderAccess.annotateWriteError(blocked(), {
    platform: "win32",
    targetFolder: path.join(documents, "picked"),
    getPath,
    regQuery: async () => { throw new Error("no reg"); },
  });
  assert.equal(marked.code, folderAccess.FOLDER_ACCESS_BLOCKED, "protected-folder EPERM was not marked");

  // EACCES counts too.
  const eacces = await folderAccess.annotateWriteError(
    Object.assign(new Error("denied"), { code: "EACCES" }),
    { platform: "win32", targetFolder: path.join(documents, "picked"), getPath, regQuery: async () => { throw new Error("no reg"); } }
  );
  assert.equal(eacces.code, folderAccess.FOLDER_ACCESS_BLOCKED, "EACCES was not marked");

  // Protected, but Controlled folder access reads as off: a file lock, untouched.
  {
    const err = blocked();
    const out = await folderAccess.annotateWriteError(err, {
      platform: "win32",
      targetFolder: path.join(documents, "picked"),
      getPath,
      regQuery: async () => REG_DWORD("0"),
    });
    assert.equal(out.code, "EPERM", "EPERM with Controlled folder access off was marked");
  }

  // Not protected: untouched whatever Controlled folder access reads as (an
  // EPERM there is a file lock, not this block).
  for (const regQuery of [async () => REG_DWORD("1"), async () => REG_DWORD("0"), async () => REG_DWORD("2"), async () => { throw new Error("no reg"); }]) {
    const err = blocked();
    const out = await folderAccess.annotateWriteError(err, {
      platform: "win32",
      targetFolder: path.join(root, "Elsewhere"),
      getPath,
      regQuery,
    });
    assert.equal(out, err, "unrelated EPERM was wrapped");
    assert.equal(out.code, "EPERM", "unrelated EPERM lost its code");
  }

  // Creating under the block fails with ENOENT (EBADF when overwriting):
  // marked only while Controlled folder access reads as on.
  for (const code of ["ENOENT", "EBADF"]) {
    const on = await folderAccess.annotateWriteError(Object.assign(new Error(code), { code }), {
      platform: "win32", targetFolder: path.join(documents, "picked"), getPath, regQuery: async () => REG_DWORD("1"),
    });
    assert.equal(on.code, folderAccess.FOLDER_ACCESS_BLOCKED, `${code} with Controlled folder access on was not marked`);
    for (const regQuery of [async () => REG_DWORD("0"), async () => { throw new Error("no reg"); }]) {
      const out = await folderAccess.annotateWriteError(Object.assign(new Error(code), { code }), {
        platform: "win32", targetFolder: path.join(documents, "picked"), getPath, regQuery,
      });
      assert.equal(out.code, code, `${code} was marked without Controlled folder access known on`);
    }
  }

  // The code also leads the message: IPC hands the page only the message.
  assert.match(marked.message, /^FOLDER_ACCESS_BLOCKED: /, "marked message lost its code prefix");

  // The pre-check: a protected folder that refuses a new file throws the
  // marked error; writable, unprotected or non-Windows folders pass.
  const picked = path.join(documents, "picked");
  await assert.rejects(
    folderAccess.assertFolderWritable(picked, { platform: "win32", getPath, probe: async () => ({ ok: false, code: "ENOENT" }) }),
    (error) => error.code === folderAccess.FOLDER_ACCESS_BLOCKED && /^FOLDER_ACCESS_BLOCKED: /.test(error.message),
    "blocked protected folder passed the pre-check"
  );
  await folderAccess.assertFolderWritable(picked, { platform: "win32", getPath, probe: async () => ({ ok: true, code: "" }) });
  let probed = false;
  const noteProbe = async () => { probed = true; return { ok: false, code: "EPERM" }; };
  await folderAccess.assertFolderWritable(path.join(root, "Elsewhere"), { platform: "win32", getPath, probe: noteProbe });
  await folderAccess.assertFolderWritable(picked, { platform: "linux", getPath, probe: noteProbe });
  assert.equal(probed, false, "pre-check probed an unprotected or non-Windows folder");

  // Off Windows, or a different error code: untouched, and no registry read.
  let asked = false;
  const linuxErr = blocked();
  const linuxOut = await folderAccess.annotateWriteError(linuxErr, {
    platform: "linux",
    targetFolder: path.join(documents, "picked"),
    getPath,
    regQuery: async () => { asked = true; return REG_DWORD("1"); },
  });
  assert.equal(linuxOut, linuxErr, "non-Windows error was wrapped");
  assert.equal(asked, false, "registry queried off Windows");

  const enospc = Object.assign(new Error("no space"), { code: "ENOSPC" });
  const enospcOut = await folderAccess.annotateWriteError(enospc, {
    platform: "win32",
    targetFolder: path.join(documents, "picked"),
    getPath,
    regQuery: async () => REG_DWORD("1"),
  });
  assert.equal(enospcOut, enospc, "unrelated error code was wrapped");

  // The renderer side: one mapping, blocked errors get the plain message.
  const renderer = await import("../src/lib/folderAccessErrors.js");
  assert.equal(renderer.FOLDER_ACCESS_BLOCKED, folderAccess.FOLDER_ACCESS_BLOCKED, "renderer and main codes disagree");
  assert.equal(renderer.isFolderAccessBlocked({ code: folderAccess.FOLDER_ACCESS_BLOCKED }), true);
  assert.equal(renderer.isFolderAccessBlocked({ code: "EPERM" }), false);
  assert.equal(renderer.isFolderAccessBlocked(new Error("FOLDER_ACCESS_BLOCKED: Windows blocked writing to x.")), true, "code-less IPC error not recognized");
  assert.equal(renderer.isFolderAccessBlocked(new Error("EPERM: FOLDER_ACCESS_BLOCKED later")), false);
  assert.equal(renderer.isFolderAccessBlocked(null), false);
  const message = renderer.folderAccessErrorMessage({ code: folderAccess.FOLDER_ACCESS_BLOCKED, message: "raw EPERM" }, "fallback");
  assert.equal(
    message,
    "Windows Security blocked Autochart from saving here. Allow Autochart in Controlled folder access, or pick a folder outside Documents.",
    "blocked write did not get the plain message"
  );
  assert.equal(renderer.folderAccessErrorMessage({ code: "ENOSPC", message: "disk full" }, "fallback"), "disk full", "unrelated error message changed");
  assert.equal(renderer.folderAccessErrorMessage(null, "fallback"), "fallback", "fallback lost");
  const remapped = renderer.remapFolderAccessError({ code: folderAccess.FOLDER_ACCESS_BLOCKED, message: "raw" });
  assert.equal(remapped.code, folderAccess.FOLDER_ACCESS_BLOCKED, "remap lost the code");
  assert.equal(remapped.message, message, "remap kept the raw message");
  const other = { code: "ENOSPC", message: "disk full" };
  assert.equal(renderer.remapFolderAccessError(other), other, "remap wrapped an unrelated error");
}

// --- Part 7: FFmpeg writes to temp on Windows, Autochart puts the file in place ---

async function testFfmpegOutput(root) {
  await fsp.mkdir(root, { recursive: true });
  const dest = path.join(root, "song.ogg");
  const direct = ffmpegOutput(dest, { platform: "linux" });
  assert.equal(direct.path, dest, "FFmpeg should write straight to the file off Windows");
  assert.equal(await direct.finish(Promise.resolve(7)), 7);

  const output = ffmpegOutput(dest, { platform: "win32" });
  assert.notEqual(path.dirname(output.path), root, "FFmpeg would write into the picked folder");
  assert.equal(path.extname(output.path), ".ogg", "FFmpeg needs the extension to pick the format");
  await output.finish(fsp.writeFile(output.path, "sound"));
  assert.equal(await fsp.readFile(dest, "utf8"), "sound", "the finished file never arrived");
  assert.equal(fsSync.existsSync(path.dirname(output.path)), false, "temp files left behind");

  const failed = ffmpegOutput(path.join(root, "bad.ogg"), { platform: "win32" });
  await fsp.writeFile(failed.path, "half");
  await assert.rejects(failed.finish(Promise.reject(new Error("encode failed"))), /encode failed/);
  assert.equal(fsSync.existsSync(path.join(root, "bad.ogg")), false, "a failed encode left a file");
  assert.equal(fsSync.existsSync(path.dirname(failed.path)), false, "temp files left behind");
}

async function main() {
  const root = await makeTempDir("autochart-folder-access-");
  try {
    await testDefaults(path.join(root, "defaults"));
    await testProbe(path.join(root, "probe"));
    testProtectedFolders(path.join(root, "protected"));
    await testRegistry();
    await testRecovery(path.join(root, "recovery"));
    await testNoticeRecord(path.join(root, "notice"));
    await testErrorMapping(path.join(root, "mapping"));
    await testFfmpegOutput(path.join(root, "ffmpeg-output"));
    console.log("controlled-folder-access tests passed");
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
