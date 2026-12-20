"use strict";

// Windows Security "Controlled folder access" (ransomware protection) blocks
// unrecognized apps from writing to Documents, Desktop, Pictures, Music,
// Videos and Favorites. Reads still work. This module detects the block and
// recovers from it without admin rights: it never touches the allow-list, the
// registry or Windows Defender itself.
//
// What Node sees under the block: creating a file or folder fails with ENOENT,
// overwriting an existing file with EBADF, renaming or deleting with EPERM.
// A recursive mkdir that has to create a folder never returns (it retries the
// ENOENT forever), so writes into a protected folder are probed first.
//
// Everything takes injectable platform / fs / registry readers so the logic
// is testable off Windows.

const path = require("path");
const { execFile } = require("child_process");

const FOLDER_ACCESS_BLOCKED = "FOLDER_ACCESS_BLOCKED";
// Codes a refused write can surface with. EPERM/EACCES also come from file
// locks, so they count only while Controlled folder access isn't known to be
// off; ENOENT/EBADF are ordinary errors too, so they count only while it is
// known to be on.
const WRITE_BLOCKED_CODES = new Set(["EPERM", "EACCES"]);
const CREATE_BLOCKED_CODES = new Set(["ENOENT", "EBADF"]);
// The probe's own codes: a new file in a folder that exists can't be missing
// or locked, so any of these there means the folder refuses writes.
const PROBE_BLOCKED_CODES = new Set(["EPERM", "EACCES", "ENOENT", "ETIMEDOUT"]);
const PROBE_TIMEOUT_MS = 5000;

// app.getPath names of the folders Controlled folder access protects.
// "favorites" has no Electron name; it resolves only where the host provides it.
const PROTECTED_PATH_NAMES = Object.freeze([
  "documents",
  "desktop",
  "pictures",
  "music",
  "videos",
  "favorites",
]);

const CFA_VALUE_NAME = "EnableControlledFolderAccess";
const CFA_KEYS = Object.freeze([
  // A policy key wins over the local setting when both are present.
  "HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows Defender\\Windows Defender Exploit Guard\\Controlled Folder Access",
  "HKLM\\SOFTWARE\\Microsoft\\Windows Defender\\Windows Defender Exploit Guard\\Controlled Folder Access",
]);

function defaultRegQuery(keyPath, valueName) {
  return new Promise((resolve, reject) => {
    execFile("reg", ["query", keyPath, "/v", valueName], { windowsHide: true }, (error, stdout) => {
      if (error) reject(error);
      else resolve(String(stdout || ""));
    });
  });
}

// Reads one REG_DWORD value out of `reg query` output. Null when absent.
function parseRegDword(stdout, valueName = CFA_VALUE_NAME) {
  const text = String(stdout || "");
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*(\S+)\s+REG_DWORD\s+0x([0-9a-fA-F]+)\s*$/);
    if (match && match[1].toLowerCase() === String(valueName).toLowerCase()) {
      return parseInt(match[2], 16);
    }
  }
  return null;
}

// true = blocking, false = off or audit-only (2), null = unknown/unreadable.
// Never throws; a missing reg.exe or key just reads as unknown.
async function isControlledFolderAccessOn({ platform = process.platform, regQuery = defaultRegQuery } = {}) {
  if (platform !== "win32") return null;
  for (const keyPath of CFA_KEYS) {
    let stdout;
    try {
      stdout = await regQuery(keyPath, CFA_VALUE_NAME);
    } catch {
      continue; // key or value missing, or reg unavailable
    }
    const value = parseRegDword(stdout);
    if (value === null) continue;
    return value === 1;
  }
  return null;
}

async function nearestExistingFolder(fs, folder) {
  let current = path.resolve(folder);
  for (;;) {
    try {
      if ((await fs.stat(current)).isDirectory()) return current;
      return "";
    } catch (error) {
      if (error?.code !== "ENOENT") return "";
    }
    const parent = path.dirname(current);
    if (parent === current) return "";
    current = parent;
  }
}

// Writes one byte to a brand-new uniquely named file in the folder (or, when
// it doesn't exist yet, in its nearest existing parent, since that is where a
// write would first create something) and deletes it. Never creates folders:
// a recursive mkdir hangs under the block. Never throws, and gives up after a
// few seconds rather than hold up startup or an export.
async function probeWritable(folder, { fs = require("fs/promises"), timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const target = String(folder || "");
  if (!target) return { ok: false, code: "" };
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, code: "ETIMEDOUT" }), timeoutMs);
  });
  const attempt = (async () => {
    const existing = await nearestExistingFolder(fs, target);
    if (!existing) return { ok: false, code: "ENOENT_PARENT" };
    const unique = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const filePath = path.join(existing, `.autochart-write-probe-${unique}`);
    try {
      await fs.writeFile(filePath, Buffer.from([0]), { flag: "wx" });
      await fs.rm(filePath, { force: true }).catch(() => {});
      return { ok: true, code: "" };
    } catch (error) {
      await fs.rm(filePath, { force: true }).catch(() => {});
      return { ok: false, code: String(error?.code || "") };
    }
  })();
  try {
    return await Promise.race([attempt, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function resolveProtectedRoots({ platform = process.platform, getPath } = {}) {
  if (platform !== "win32" || typeof getPath !== "function") return [];
  const roots = [];
  for (const name of PROTECTED_PATH_NAMES) {
    try {
      const value = getPath(name);
      if (typeof value === "string" && value.trim()) roots.push(path.resolve(value));
    } catch {
      // Unknown path name on this host; skip it.
    }
  }
  return roots;
}

function isInsideRoot(root, target, platform) {
  // Windows paths compare case-insensitively.
  const normalize = platform === "win32" ? (value) => value.toLowerCase() : (value) => value;
  const relative = path.relative(normalize(root), normalize(target));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

// The protected root containing `folder`, or "" when it isn't inside one.
function protectedFolderRoot(folder, options = {}) {
  const platform = options.platform ?? process.platform;
  const target = String(folder || "").trim();
  if (!target) return "";
  const resolved = path.resolve(target);
  for (const root of resolveProtectedRoots({ ...options, platform })) {
    if (isInsideRoot(root, resolved, platform)) return root;
  }
  return "";
}

function isProtectedFolder(folder, options = {}) {
  return Boolean(protectedFolderRoot(folder, options));
}

function sameFolder(left, right, platform) {
  const a = path.resolve(String(left || ""));
  const b = path.resolve(String(right || ""));
  return platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

// IPC passes only an error's message to the page, so the code also leads the
// message; preload turns it back into the code.
function markBlocked(error) {
  error.code = FOLDER_ACCESS_BLOCKED;
  const message = String(error.message || "");
  if (!message.startsWith(FOLDER_ACCESS_BLOCKED)) error.message = `${FOLDER_ACCESS_BLOCKED}: ${message}`;
  return error;
}

function blockedError(folder) {
  return markBlocked(new Error(`Windows blocked writing to ${folder}.`));
}

// Marks a failed write as a Controlled folder access block so the renderer can
// show a plain explanation instead of a raw EPERM. Only errors on Windows
// into a protected folder are marked (see the code sets above); every other
// error passes through untouched.
async function annotateWriteError(error, {
  platform = process.platform,
  targetFolder = "",
  getPath = null,
  regQuery = defaultRegQuery,
} = {}) {
  if (platform !== "win32" || !error) return error;
  const lockLike = WRITE_BLOCKED_CODES.has(error.code);
  if (!lockLike && !CREATE_BLOCKED_CODES.has(error.code)) return error;
  if (!targetFolder || !isProtectedFolder(targetFolder, { platform, getPath })) return error;
  const on = await isControlledFolderAccessOn({ platform, regQuery });
  if (lockLike ? on === false : on !== true) return error;
  return markBlocked(error);
}

// Before writing into a folder: on Windows, if it is a protected folder that
// refuses a new file, throw the marked error instead of starting a write that
// could hang or leave half an export behind. Elsewhere it does nothing.
async function assertFolderWritable(folder, {
  platform = process.platform,
  getPath = null,
  probe = null,
} = {}) {
  if (platform !== "win32") return;
  const target = String(folder || "").trim();
  if (!target || !isProtectedFolder(target, { platform, getPath })) return;
  const result = await (probe || probeWritable)(target);
  if (!result?.ok && PROBE_BLOCKED_CODES.has(result?.code)) throw blockedError(target);
}

async function folderExists(fs, folder) {
  try {
    return (await fs.stat(folder)).isDirectory();
  } catch {
    return false;
  }
}

// Startup recovery: the projects folder sits in a protected folder and a write
// probe was refused with EPERM/EACCES. Copies the existing projects to the
// LocalAppData default (reads still work under Controlled folder access),
// switches the setting and records a one-time notice. Originals are left
// untouched — deleting them is blocked too. A project whose copy fails keeps
// its original and doesn't stop the others. Does nothing when the probe
// passes, the folder isn't protected, or the platform isn't Windows.
async function recoverBlockedProjectsFolder({
  platform = process.platform,
  fs = require("fs/promises"),
  settings = null,
  recoveryFolder = "",
  getPath = null,
  probe = null,
  listProjectIds = null,
  copyProject = null,
  saveSettings = null,
  writeNotice = null,
} = {}) {
  const idle = { switched: false, from: "", to: "", copied: [], failed: [], skipped: [] };
  if (platform !== "win32") return idle;
  const from = String(settings?.projectsFolder || "").trim();
  if (!from) return idle;
  const root = protectedFolderRoot(from, { platform, getPath });
  if (!root) return idle;
  const probeFolder = probe || ((folder) => probeWritable(folder, { fs }));
  const probeResult = await probeFolder(from);
  if (probeResult?.ok) return idle;
  if (!PROBE_BLOCKED_CODES.has(probeResult?.code)) return idle;
  const to = String(recoveryFolder || "").trim();
  if (!to || sameFolder(from, to, platform)) return idle;
  // The target must accept writes too, or the switch would strand the library.
  const targetProbe = await probeFolder(to);
  if (!targetProbe?.ok) return idle;

  let ids = [];
  if (typeof listProjectIds === "function") {
    try {
      ids = await listProjectIds(from);
    } catch {
      return idle; // can't enumerate; switching blind could hide projects
    }
  }
  if (!Array.isArray(ids)) ids = [];

  const copied = [];
  const failed = [];
  const skipped = [];
  for (const id of ids) {
    const sourceDir = path.join(from, String(id));
    const destDir = path.join(to, String(id));
    // Copies land under a temporary name and are renamed when complete, so a
    // copy cut short by a quit is never mistaken for a finished one.
    const stageDir = path.join(to, `.${id}.autochart-copy`);
    try {
      if (await folderExists(fs, destDir)) {
        skipped.push(String(id));
        continue;
      }
      if (typeof copyProject !== "function") throw new Error("No project copy available.");
      await fs.rm(stageDir, { recursive: true, force: true });
      await copyProject(sourceDir, stageDir);
      await fs.rename(stageDir, destDir);
      copied.push(String(id));
    } catch {
      // Keep going; the original stays where it is and any partial copy is
      // removed so a later run can retry cleanly.
      failed.push(String(id));
      await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  if (typeof saveSettings === "function") await saveSettings({ projectsFolder: to });
  if (typeof writeNotice === "function") {
    await writeNotice({
      occurredAt: new Date().toISOString(),
      fromFolder: from,
      folder: to,
      place: path.basename(root),
      copied,
      failed,
      skipped,
    });
  }
  return { switched: true, from, to, copied, failed, skipped };
}

module.exports = {
  CFA_KEYS,
  CFA_VALUE_NAME,
  CREATE_BLOCKED_CODES,
  FOLDER_ACCESS_BLOCKED,
  PROBE_BLOCKED_CODES,
  PROTECTED_PATH_NAMES,
  WRITE_BLOCKED_CODES,
  annotateWriteError,
  assertFolderWritable,
  isControlledFolderAccessOn,
  isProtectedFolder,
  parseRegDword,
  probeWritable,
  protectedFolderRoot,
  recoverBlockedProjectsFolder,
};
