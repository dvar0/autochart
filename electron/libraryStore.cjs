const fs = require("fs/promises");
const { COPYFILE_EXCL, COPYFILE_FICLONE } = require("fs").constants;
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");
const { pathToFileURL } = require("url");
const { resolveFfmpegPath } = require("./ffmpegPath.cjs");
const { ffmpegOutput } = require("./ffmpegOutput.cjs");
const { isStrictChild, safeFolderName, strictFileName } = require("./pathSafety.cjs");
const { fsyncDirectory: syncDirectory, fsyncHandle, promoteStagedFile, streamVerifiedToStaging } = require("./fileSafety.cjs");
const { writeStemAudio } = require("./stemExport.cjs");
const { packSngFile, readSngFileIndex, sngFileState } = require("./sngFile.cjs");
const { retryWindowsTransient } = require("./windowsFs.cjs");
const {
  ROLE_POLICY,
  assertInlineMediaAsset,
  assertMediaAssetMetadata,
  mediaAssetRole,
  mimeFromMediaFileName,
} = require("./mediaAssetPolicy.cjs");

const AUDIO_NAME = "song.bin";
const ALBUM_NAME = "album.bin";
const BACKGROUND_NAME = "background.bin";
const CHART_NAME = "notes.chart";
const MANIFEST_NAME = "song.json";
const EXPORT_CACHE_NAME = ".export-cache";
const SAFE_ID_RE = /^[a-zA-Z0-9_-]+$/;
const SOURCE_ASSET = Symbol("autochart.library.sourceAsset");
const CLONE_HERO_ASSET_NAMES = [
  "notes.chart",
  "notes.mid",
  "notes.midi",
  "song.ini",
  "song.ogg",
  "song.mp3",
  "song.wav",
  "song.flac",
  "song.m4a",
  "song.aac",
  "song.opus",
  "song.aiff",
  "song.aif",
  "song.mp4",
  // Part stems of a "Mute a part on a miss" export (stemExport.cjs).
  "guitar.ogg",
  "bass.ogg",
  "drums.ogg",
  "vocals.ogg",
  "album.png",
  "album.jpg",
  "background.png",
  "background.jpg",
  "background.webp",
  "background.mp4",
  "video.mp4",
  "video.webm",
  "video.ogv",
];
const CLONE_HERO_ASSET_SET = new Set(CLONE_HERO_ASSET_NAMES);
const CLONE_HERO_MANAGED_RE = /^(?:notes\.(?:chart|mid|midi)|song\.(?:ini|ogg|mp3|opus|wav|flac|m4a|aac|aiff?|mp4)|(?:guitar|bass|drums|vocals|keys|rhythm)(?:_\d+)?\.(?:ogg|wav)|album\.(?:png|jpe?g)|background\.(?:png|jpe?g|webp|mp4)|video\.(?:mp4|webm|ogv))$/i;

function isCloneHeroManagedAsset(name) {
  const lower = String(name || "").toLowerCase();
  return CLONE_HERO_ASSET_SET.has(lower) || CLONE_HERO_MANAGED_RE.test(lower);
}

function getUserDataPath(context) {
  if (typeof context === "string") return context;
  return String(context?.userDataPath || "");
}

function getLibraryRoot(context) {
  if (context && typeof context === "object" && context.projectsFolder) {
    return path.resolve(String(context.projectsFolder));
  }
  return path.join(getUserDataPath(context), "library", "songs");
}

function safeSongId(id) {
  if (!id || typeof id !== "string" || !SAFE_ID_RE.test(id)) {
    throw new Error("Invalid song id.");
  }
  return id;
}

function safeFileName(fileName, fallback) {
  const base = path.basename(String(fileName || fallback || ""));
  return safeFolderName(base.replace(/[^a-zA-Z0-9._ -]/g, "_"), fallback);
}

function shortHash(...parts) {
  const h = crypto.createHash("sha1");
  for (const part of parts) {
    if (part == null) continue;
    h.update(String(part));
    h.update("\0");
  }
  return h.digest("hex").slice(0, 12);
}

async function fileExists(filePath) {
  if (!filePath) return false;
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function isOggAudioAsset(fileName) {
  return String(fileName || "").toLowerCase().endsWith(".ogg");
}

async function atomicWrite(filePath, data, beforeCommit = null) {
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  try {
    await fs.writeFile(tmp, data);
    await beforeCommit?.();
    await retryWindowsTransient(() => fs.rename(tmp, filePath), { verify: beforeCommit });
  } catch (err) {
    await fs.rm(tmp, { force: true });
    throw err;
  }
}

async function cachePathForSource(cacheDir, src, prefix, ext, variant) {
  const stat = await fs.stat(src);
  // fs.cp preserves timestamps through Date's millisecond precision. Round on
  // both sides so staging a file with fractional milliseconds keeps its cache
  // key, instead of occasionally triggering another full video conversion.
  const key = shortHash(variant, path.basename(src), stat.size, Math.round(stat.mtimeMs));
  return path.join(cacheDir, `${prefix}-${key}${ext}`);
}

async function copyCachedOrTranscode({ cachePath, dest, args }) {
  if (!(await fileExists(cachePath))) {
    await fs.mkdir(path.dirname(cachePath), { recursive: true });
    const ext = path.extname(cachePath);
    const stem = ext ? cachePath.slice(0, -ext.length) : cachePath;
    const tmp = `${stem}.tmp-${process.pid}-${Date.now()}${ext}`;
    try {
      await fs.rm(tmp, { force: true });
      const output = ffmpegOutput(tmp);
      await output.finish(runFfmpeg([...args, output.path]));
      await fs.rename(tmp, cachePath);
    } catch (err) {
      await fs.rm(tmp, { force: true });
      throw err;
    }
  }
  await fs.copyFile(cachePath, dest, COPYFILE_FICLONE);
}

function extFromMime(mime, fallback) {
  const value = String(mime || "").toLowerCase();
  if (!value) return fallback;
  if (value.startsWith("video/") && value.includes("ogg")) return ".ogv";
  if (value.startsWith("video/") && (value.includes("mp4") || value.includes("quicktime"))) return ".mp4";
  if (value.startsWith("video/") && value.includes("webm")) return ".webm";
  if (value.startsWith("video/") && value.includes("matroska")) return ".mkv";
  if (value.includes("flac")) return ".flac";
  if (value.includes("aac")) return ".aac";
  if (value.includes("aiff")) return ".aiff";
  if (value.startsWith("audio/") && (value.includes("mp4") || value.includes("m4a"))) return ".m4a";
  if (value.includes("opus")) return ".opus";
  if (value.includes("ogg")) return ".ogg";
  if (value.includes("mpeg") || value.includes("mp3")) return ".mp3";
  if (value.includes("wav")) return ".wav";
  if (value.includes("png")) return ".png";
  if (value.includes("jpeg") || value.includes("jpg")) return ".jpg";
  if (value.includes("webp")) return ".webp";
  if (value.includes("gif")) return ".gif";
  return fallback;
}

function roleScopedName(role, asset, fallbackName, fallbackExt = ".ogg") {
  const raw = safeFileName(asset?.name || fallbackName, fallbackName);
  let ext = path.extname(raw).toLowerCase();
  const replaceLegacyBin = ext === ".bin" && asset?.mime;
  if (!ext || replaceLegacyBin) ext = extFromMime(asset?.mime, fallbackExt);
  const originalExt = path.extname(raw);
  const rawStem = originalExt
    ? raw.slice(0, -originalExt.length)
    : raw;
  const stem = (rawStem || role).slice(0, 160).replace(/[ .]+$/g, "") || role;
  const nonce = shortHash(role, crypto.randomUUID());
  return safeFileName(`${role}-${stem}-${nonce}${ext}`, `${role}-${nonce}${fallbackExt}`);
}

function resolveAssetNames(assets) {
  const audio = assets?.audio;
  const albumArt = assets?.albumArt;
  const background = assets?.background;
  return {
    audioFile: roleScopedName("audio", audio, AUDIO_NAME, ".ogg"),
    albumFile: roleScopedName("album", albumArt, ALBUM_NAME, ".png"),
    bgFile: roleScopedName(
      "background",
      background,
      BACKGROUND_NAME,
      background?.type === "video" ? ".mp4" : ".png"
    ),
  };
}

// Every project file a stored real-stem declaration points at.
function stemDeclaredFiles(stems) {
  if (!stems || typeof stems !== "object") return [];
  if (stems.origin === "rb-mogg") return typeof stems.source === "string" && stems.source ? [stems.source] : [];
  if (stems.origin === "folder-import" && stems.stems && typeof stems.stems === "object") {
    return Object.values(stems.stems).flatMap((entries) =>
      Array.isArray(entries) ? entries.map((entry) => entry?.file).filter((file) => typeof file === "string" && file) : []
    );
  }
  return [];
}

async function assertSelectedSource(source, role) {
  if (!source?.path) throw new Error("Selected media source is missing.");
  const stat = await fs.lstat(source.path);
  if (
    stat.isSymbolicLink() ||
    !stat.isFile() ||
    stat.dev !== source.device ||
    stat.ino !== source.inode ||
    stat.size !== source.size ||
    stat.mtimeMs !== source.lastModified ||
    await fs.realpath(source.path) !== source.path
  ) {
    throw new Error("Selected media file changed before it could be saved.");
  }
  assertMediaAssetMetadata(role, {
    name: source.name,
    mime: source.mime,
    size: stat.size,
  });
  return stat;
}

async function atomicCopySelected(filePath, source, role, beforeCommit = null, streamOptions = {}) {
  await beforeCommit?.();
  const expectedIdentity = {
    device: source.device,
    inode: source.inode,
    size: source.size,
    lastModified: source.lastModified,
  };
  await assertSelectedSource(source, role);
  const parent = path.dirname(filePath);
  const staged = await streamVerifiedToStaging(source.path, parent, {
    rootDirectory: parent,
    expectedIdentity,
    label: "Selected media file",
    ...streamOptions,
  });
  try {
    await beforeCommit?.();
    await promoteStagedFile(staged.temporary, filePath, {
      rootDirectory: parent,
      label: "Selected media file",
    });
  } finally {
    await fs.rm(staged.temporary, { force: true });
  }
}

async function writeAsset(dir, fileName, asset, role, beforeCommit = null) {
  if (!asset) return;
  const source = asset[SOURCE_ASSET];
  if (source) {
    await atomicCopySelected(path.join(dir, fileName), source, role, beforeCommit);
    return;
  }
  if (!Object.hasOwn(asset, "data")) return;
  assertInlineMediaAsset(role, asset);
  await beforeCommit?.();
  const buf = Buffer.from(asset.data);
  await atomicWrite(path.join(dir, fileName), buf, beforeCommit);
}

function projectWorkPath(root, id, label) {
  const candidate = path.join(
    root,
    `.${safeSongId(id)}.autochart-${label}-${process.pid}-${crypto.randomUUID()}`
  );
  if (!isStrictChild(root, candidate) || path.dirname(candidate) !== root) {
    throw new Error("Project transaction path escaped the projects folder.");
  }
  return candidate;
}

async function directoryState(root, candidate, { allowMissing = false } = {}) {
  let stat;
  try {
    stat = await fs.lstat(candidate);
  } catch (err) {
    if (allowMissing && err?.code === "ENOENT") return null;
    throw err;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error("Project storage must be a real directory.");
  }
  const canonicalPath = await fs.realpath(candidate);
  if (canonicalPath !== candidate || path.dirname(canonicalPath) !== root) {
    throw new Error("Project storage is outside the configured projects folder.");
  }
  return { path: canonicalPath, device: stat.dev, inode: stat.ino };
}

function sameDirectoryState(left, right) {
  if (!left || !right) return left === right;
  return left.path === right.path && left.device === right.device && left.inode === right.inode;
}

async function assertRootState(root, expected) {
  const stat = await fs.lstat(root);
  if (
    stat.isSymbolicLink() ||
    !stat.isDirectory() ||
    stat.dev !== expected.device ||
    stat.ino !== expected.inode ||
    await fs.realpath(root) !== root
  ) {
    throw new Error("Projects root changed during save.");
  }
}

async function assertProjectTransactionState(root, candidate, expectedProject, stageState) {
  let current;
  try {
    current = await directoryState(root, candidate, { allowMissing: true });
  } catch {
    throw new Error("Project directory changed during save.");
  }
  if (!sameDirectoryState(current, expectedProject)) {
    throw new Error("Project directory changed during save.");
  }
  let currentStage;
  try {
    currentStage = await directoryState(root, stageState.path);
  } catch {
    throw new Error("Project staging directory changed during save.");
  }
  if (!sameDirectoryState(currentStage, stageState)) {
    throw new Error("Project staging directory changed during save.");
  }
}

// The identity of a folder (not followed through a link), or null if missing.
async function folderState(folder) {
  let stat;
  try {
    stat = await fs.lstat(folder);
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
  return { path: folder, device: stat.dev, inode: stat.ino };
}

function sameInode(left, right) {
  return Boolean(left && right) && left.device === right.device && left.inode === right.inode;
}

// Swaps a staged folder into place. The folder it replaces (`expected`, null
// if none) moves to `backup` first. If anything fails before the stage lands,
// both move back. `inspect` reads a folder's identity (null if missing) and
// `assertRoot` re-checks the folder they sit in; each caller supplies its own.
async function swapStagedFolder({
  label,
  root,
  assertRoot,
  inspect,
  destination,
  backup,
  stage,
  expected,
  beforePromote,
}) {
  const noun = label.toLowerCase();
  let backedUp = false;
  let promoted = false;
  try {
    if (expected) {
      await retryWindowsTransient(() => fs.rename(destination, backup), {
        verify: async () => {
          await assertRoot();
          if (!sameInode(await inspect(destination), expected)) {
            throw new Error(`${label} directory changed during promotion.`);
          }
          if (await inspect(backup, { allowMissing: true })) {
            throw new Error(`${label} backup destination changed during promotion.`);
          }
          if (!sameInode(await inspect(stage.path), stage)) {
            throw new Error(`${label} staging directory changed during promotion.`);
          }
        },
      });
      backedUp = true;
      if (!sameInode(await inspect(backup), expected)) {
        throw new Error(`${label} directory changed during promotion.`);
      }
    }
    await beforePromote?.();
    await assertRoot();
    if (await inspect(destination, { allowMissing: true })) {
      throw new Error(`${label} destination changed during promotion.`);
    }
    if (!sameInode(await inspect(stage.path), stage)) {
      throw new Error(`${label} staging directory changed during promotion.`);
    }
    if (backedUp && !sameInode(await inspect(backup), expected)) {
      throw new Error(`${label} backup changed during promotion.`);
    }
    await syncDirectory(root);
    await retryWindowsTransient(() => fs.rename(stage.path, destination), {
      verify: async () => {
        await assertRoot();
        if (await inspect(destination, { allowMissing: true })) {
          throw new Error(`${label} destination changed during promotion.`);
        }
        if (!sameInode(await inspect(stage.path), stage)) {
          throw new Error(`${label} staging directory changed during promotion.`);
        }
        if (backedUp && !sameInode(await inspect(backup), expected)) {
          throw new Error(`${label} backup changed during promotion.`);
        }
      },
    });
    promoted = true;
    if (!sameInode(await inspect(destination), stage)) {
      throw new Error(`${label} staging directory changed during promotion.`);
    }
    await syncDirectory(root);
  } catch (promotionError) {
    try {
      if (promoted) {
        if (!sameInode(await inspect(destination), stage)) {
          throw new Error(`Promoted ${noun} changed before rollback.`);
        }
        if (await inspect(stage.path, { allowMissing: true })) {
          throw new Error(`${label} staging path is occupied during rollback.`);
        }
        await retryWindowsTransient(() => fs.rename(destination, stage.path), {
          verify: async () => {
            await assertRoot();
            if (!sameInode(await inspect(destination), stage)) {
              throw new Error(`Promoted ${noun} changed before rollback.`);
            }
            if (await inspect(stage.path, { allowMissing: true })) {
              throw new Error(`${label} staging path is occupied during rollback.`);
            }
          },
        });
        promoted = false;
      }
      if (backedUp) {
        if (await inspect(destination, { allowMissing: true })) {
          throw new Error(`${label} destination is occupied during rollback.`);
        }
        if (!sameInode(await inspect(backup), expected)) {
          throw new Error(`${label} backup changed during rollback.`);
        }
        await retryWindowsTransient(() => fs.rename(backup, destination), {
          verify: async () => {
            await assertRoot();
            if (await inspect(destination, { allowMissing: true })) {
              throw new Error(`${label} destination is occupied during rollback.`);
            }
            if (!sameInode(await inspect(backup), expected)) {
              throw new Error(`${label} backup changed during rollback.`);
            }
          },
        });
        if (!sameInode(await inspect(destination), expected)) {
          throw new Error(`${label} backup changed during rollback.`);
        }
        backedUp = false;
      }
      await syncDirectory(root);
    } catch (rollbackError) {
      const error = new Error(
        `${label} save failed and the prior ${noun} could not be restored. ` +
        `Its backup remains at ${backup}. ${promotionError.message} ` +
        `Rollback failed: ${rollbackError.message}`
      );
      error.cause = promotionError;
      throw error;
    }
    throw promotionError;
  }

  if (backedUp) {
    try {
      await retryWindowsTransient(() => fs.rm(backup, { recursive: true, force: true }), {
        verify: async () => {
          await assertRoot();
          if (!sameInode(await inspect(backup), expected)) {
            throw new Error(`${label} backup changed before cleanup.`);
          }
        },
      });
      if (await inspect(backup, { allowMissing: true })) {
        throw new Error(`${label} backup remained after cleanup.`);
      }
      await syncDirectory(root);
    } catch (cleanupError) {
      // The new folder is already durably promoted. Keep the exact prior
      // backup rather than reporting a false save failure or deleting it by a
      // broader cleanup path.
      console.error(`Saved ${noun}, but could not remove prior backup at ${backup}: ${cleanupError.message}`);
    }
  }
}

async function promoteStagedProject({
  root,
  rootState,
  candidate,
  expectedProject,
  stageState,
  backup,
  beforeStagePromote,
}) {
  await assertRootState(root, rootState);
  await assertProjectTransactionState(root, candidate, expectedProject, stageState);
  await swapStagedFolder({
    label: "Project",
    root,
    assertRoot: () => assertRootState(root, rootState),
    inspect: (folder, options) => directoryState(root, folder, options),
    destination: candidate,
    backup,
    stage: stageState,
    expected: expectedProject,
    beforePromote: beforeStagePromote,
  });
}

// Links a file into a stage, or copies it where links don't work (FAT/exFAT,
// some network shares). Returns false if it had to copy.
async function linkOrCopyFile(source, target) {
  try {
    await fs.link(source, target);
    return true;
  } catch (err) {
    if (err?.code === "EEXIST") throw err;
    await fs.cp(source, target, {
      mode: COPYFILE_EXCL | COPYFILE_FICLONE,
      force: false,
      errorOnExist: true,
      // Export cache names come from the media's modified time.
      preserveTimestamps: true,
    });
    return false;
  }
}

// A save stages a new project folder next to the old one. Media and export
// cache files are linked into it, not copied: nothing writes those files in
// place (every write goes to a new file renamed into place), so the stage
// and the old folder can share them. song.json and the chart are copied, as
// are any files this code doesn't know, so a save never shares a file it
// might rewrite.
function linkedProjectFile(relative, linkedNames) {
  return relative.startsWith(`${EXPORT_CACHE_NAME}/`) || linkedNames.has(relative);
}

// A save normally hard-links media into its stage, so a paused playback
// stream keeps the same file identity across the folder swap. Filesystems
// without hard links (some cloud/removable shares) copy instead, giving the
// media a new inode; record that exact old->new identity transition for the
// project's final path so the stream may follow a copy our own save made,
// without ever accepting an unrelated replacement.
const mediaCopyLineage = new Map();
const MAX_MEDIA_LINEAGE_PER_PATH = 64;

function mediaIdentity(value) {
  return {
    device: value?.device ?? value?.dev,
    inode: value?.inode ?? value?.ino,
    size: value?.size,
    lastModified: value?.lastModified ?? value?.mtimeMs,
  };
}

function sameMediaIdentity(left, right) {
  return Boolean(left && right) &&
    left.device === right.device &&
    left.inode === right.inode &&
    left.size === right.size &&
    left.lastModified === right.lastModified;
}

function mediaLineageKey(filePath) {
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function recordCopiedMediaIdentity(finalPath, fromStat, toStat) {
  const from = mediaIdentity(fromStat);
  const to = mediaIdentity(toStat);
  if (sameMediaIdentity(from, to)) return;
  const key = mediaLineageKey(finalPath);
  let entries = mediaCopyLineage.get(key);
  if (!entries) {
    entries = [];
    mediaCopyLineage.set(key, entries);
  }
  entries.push({ from, to });
  if (entries.length > MAX_MEDIA_LINEAGE_PER_PATH) entries.splice(0, entries.length - MAX_MEDIA_LINEAGE_PER_PATH);
  if (mediaCopyLineage.size > 2000) {
    const oldest = mediaCopyLineage.keys().next().value;
    if (oldest !== undefined) mediaCopyLineage.delete(oldest);
  }
}

function acceptCopiedMediaIdentity(filePath, expected, current) {
  const entries = mediaCopyLineage.get(mediaLineageKey(filePath));
  if (!entries?.length) return false;
  const expectedIdentity = mediaIdentity(expected);
  const currentIdentity = mediaIdentity(current);
  if (sameMediaIdentity(expectedIdentity, currentIdentity)) return true;
  const seen = new Set();
  const pending = [expectedIdentity];
  while (pending.length) {
    const cursor = pending.shift();
    const marker = JSON.stringify(cursor);
    if (seen.has(marker)) continue;
    seen.add(marker);
    for (const entry of entries) {
      if (!sameMediaIdentity(entry.from, cursor)) continue;
      if (sameMediaIdentity(entry.to, currentIdentity)) return true;
      pending.push(entry.to);
    }
  }
  return false;
}

// Returns the names it linked: those files hold nothing new, so the save
// doesn't sync them (on Windows a sync opens a file for writing, which a
// file another program has open can refuse). `options.copyAll` copies every
// file instead of linking, for copies that must not share inodes with the
// source (the Controlled folder access recovery, folderAccess.cjs).
async function copyProjectContents(sourceDir, stageDir, manifest = null, options = {}) {
  const linked = new Set();
  const linkedNames = new Set([
    manifest?.assets?.audio,
    manifest?.assets?.albumArt,
    manifest?.assets?.background?.file,
    ...stemDeclaredFiles(manifest?.assets?.stems),
  ].filter((name) => typeof name === "string" && name && name !== MANIFEST_NAME));
  const visit = async (relativeDir) => {
    const entries = await fs.readdir(path.join(sourceDir, relativeDir), { withFileTypes: true });
    for (const entry of entries) {
      const relative = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      const source = path.join(sourceDir, relative);
      const target = path.join(stageDir, relative);
      if (entry.isDirectory()) {
        await fs.mkdir(target);
        await visit(relative);
      } else if (!options.copyAll && entry.isFile() && linkedProjectFile(relative, linkedNames)) {
        if (await linkOrCopyFile(source, target)) {
          linked.add(relative);
        } else if (options.lineageProjectDir && linkedNames.has(relative)) {
          const [fromStat, toStat] = await Promise.all([fs.lstat(source), fs.lstat(target)]);
          recordCopiedMediaIdentity(path.join(options.lineageProjectDir, relative), fromStat, toStat);
        }
      } else {
        await fs.cp(source, target, {
          // Independent copy-on-write files on APFS/Btrfs/etc.; ordinary copies on
          // filesystems without cloning.
          mode: COPYFILE_FICLONE,
          recursive: true,
          force: false,
          errorOnExist: true,
          dereference: false,
          verbatimSymlinks: true,
          preserveTimestamps: true,
        });
      }
    }
  };
  await visit("");
  return linked;
}

const projectWrites = new Map();
const projectBarriers = new Map();

// Per-project read/write barrier: saves and exports swap whole folders, so an
// asset lookup, open, or positional read must not run in the gap between the
// two renames. Reads are brief and concurrent; a save waits for in-flight
// reads, and a paused media stream holds no lease between pulls.
class ProjectBarrier {
  constructor() {
    this.activeReads = 0;
    this.activeWrite = false;
    this.queue = [];
  }

  runRead(operation) {
    return this._schedule("read", operation);
  }

  runWrite(operation) {
    return this._schedule("write", operation);
  }

  _schedule(type, operation) {
    return new Promise((resolve, reject) => {
      this.queue.push({ type, operation, resolve, reject });
      this._drain();
    });
  }

  _drain() {
    if (this.activeWrite) return;
    while (this.queue.length) {
      const entry = this.queue[0];
      if (entry.type === "write") {
        if (this.activeReads > 0) return;
        this.queue.shift();
        this.activeWrite = true;
        Promise.resolve()
          .then(entry.operation)
          .finally(() => {
            this.activeWrite = false;
            this._drain();
          })
          .then(entry.resolve, entry.reject);
        return;
      }
      this.queue.shift();
      this.activeReads += 1;
      Promise.resolve()
        .then(entry.operation)
        .finally(() => {
          this.activeReads -= 1;
          this._drain();
        })
        .then(entry.resolve, entry.reject);
    }
  }
}

function projectBarrierFor(context, id) {
  const key = mediaLineageKey(path.join(getLibraryRoot(context), safeSongId(id)));
  let barrier = projectBarriers.get(key);
  if (!barrier) {
    barrier = new ProjectBarrier();
    projectBarriers.set(key, barrier);
  }
  const cleanup = () => {
    if (!barrier.activeWrite && barrier.activeReads === 0 && barrier.queue.length === 0 && projectBarriers.get(key) === barrier) {
      projectBarriers.delete(key);
    }
  };
  return { key, barrier, cleanup };
}

function withProjectRead(context, id, operation) {
  const { barrier, cleanup } = projectBarrierFor(context, id);
  const task = barrier.runRead(operation);
  task.then(cleanup, cleanup);
  return task;
}

function serializeProjectWrite(context, id, operation) {
  const { key, barrier, cleanup: cleanupBarrier } = projectBarrierFor(context, id);
  const task = barrier.runWrite(operation);
  projectWrites.set(key, task);
  const cleanup = () => {
    if (projectWrites.get(key) === task) projectWrites.delete(key);
    cleanupBarrier();
  };
  task.then(cleanup, cleanup);
  return task;
}

// Settles once no project write is left running (a write queued meanwhile
// is waited for too).
async function waitForProjectWrites() {
  while (projectWrites.size) await Promise.allSettled([...projectWrites.values()]);
}

function saveSong(context, payload, options = {}) {
  return serializeProjectWrite(context, payload?.record?.id, () => saveSongUnlocked(context, payload, options));
}

function updateSong(context, id, update) {
  return serializeProjectWrite(context, id, async () => {
    const existing = await getSongUnlocked(context, id);
    if (!existing) throw new Error("Project not found in library storage.");
    const payload = await update(existing);
    return payload ? saveSongUnlocked(context, payload) : existing;
  });
}

function patchSong(context, payload) {
  const { removedVersions = [], ...patch } = payload.record;
  return updateSong(context, patch.id, async (existing) => {
    // The rule for takes a patch didn't send (shared/takeMerge.js).
    const { withStoredTakes, withStoredParts } = await import("../shared/takeMerge.js");
    const record = { ...existing, ...patch, updatedAt: Date.now() };
    for (const key of ["meta", "settings", "chart", "assets"]) {
      if (patch[key]) record[key] = { ...existing[key], ...patch[key] };
    }
    if (patch.versions !== undefined) {
      record.versions = withStoredTakes(patch.versions, existing.versions, removedVersions);
    }
    if (patch.parts) record.parts = withStoredParts(patch.parts, existing.parts);
    return { ...payload, record };
  });
}

async function saveSongUnlocked(context, payload, options = {}) {
  const record = payload?.record;
  if (!record?.id) throw new Error("Song record must include an id.");
  // A library listing leaves the takes' charts and the parts out; saving one would drop them.
  if (record.partSummary || (Array.isArray(record.versions) && record.versions.some((v) => v?.chart?.hasText && !v.chart.text))) {
    throw new Error("Cannot save a project listing; read the project in full first.");
  }
  forgetSummary(record.id);
  try {
    return await writeSong(context, payload, options);
  } finally {
    forgetSummary(record.id);
  }
}

async function writeSong(context, payload, options = {}) {
  const record = payload.record;
  const id = safeSongId(record.id);
  const root = await canonicalProjectRoot(context, { create: true });
  const rootStat = await fs.lstat(root);
  const rootState = { path: root, device: rootStat.dev, inode: rootStat.ino };
  const candidate = path.join(root, id);
  const expectedProject = await directoryState(root, candidate, { allowMissing: true });
  let existing = null;
  if (expectedProject) {
    existing = await readManifest(expectedProject.path, id);
  }
  const stage = projectWorkPath(root, id, "stage");
  const backup = projectWorkPath(root, id, "backup");
  let stageState = null;
  try {
    await options.beforeWrite?.();
    await assertRootState(root, rootState);
    let beforeCopy;
    try {
      beforeCopy = await directoryState(root, candidate, { allowMissing: true });
    } catch {
      throw new Error("Project directory changed during save.");
    }
    if (!sameDirectoryState(beforeCopy, expectedProject)) {
      throw new Error("Project directory changed during save.");
    }
    await fs.mkdir(stage);
    stageState = await directoryState(root, stage);
    const linked = expectedProject
      ? await copyProjectContents(expectedProject.path, stage, existing, { lineageProjectDir: candidate })
      : new Set();
    const assertIdentity = async () => {
      await options.beforeWrite?.();
      await assertRootState(root, rootState);
      await assertProjectTransactionState(root, candidate, expectedProject, stageState);
    };
    await assertIdentity();

    const assets = payload.assets || {};
    const names = resolveAssetNames(assets);
    let chartFile = existing?.chart?.file || record.chart?.file || CHART_NAME;
    if (typeof record.chart?.text === "string") {
      chartFile = CHART_NAME;
      await atomicWrite(path.join(stage, chartFile), record.chart.text, assertIdentity);
    }
    if (assets.audio) {
      await writeAsset(
        stage,
        names.audioFile,
        assets.audio,
        mediaAssetRole("audio", assets.audio),
        assertIdentity
      );
    }
    if (assets.albumArt) {
      await writeAsset(
        stage,
        names.albumFile,
        assets.albumArt,
        mediaAssetRole("albumArt", assets.albumArt),
        assertIdentity
      );
    }
    if (assets.background) {
      await writeAsset(
        stage,
        names.bgFile,
        assets.background,
        mediaAssetRole("background", assets.background),
        assertIdentity
      );
    }

    // Missing upload bytes preserve media; an explicit null declaration removes it.
    const clearBackground = !assets.background && record.assets?.background === null;
    const clearAlbumArt = !assets.albumArt && record.assets?.albumArt === null;
    const songStemSources = Array.isArray(assets.stemSources) ? assets.stemSources : [];
    const requestedStems = record.assets && Object.hasOwn(record.assets, "stems") ? record.assets.stems : undefined;
    let mergedStems = null;
    const stemWrites = [];
    if (requestedStems !== null) {
      let stemsDeclaration = requestedStems;
      if (stemsDeclaration === undefined) {
        stemsDeclaration = existing?.assets?.stems || null;
      }
      // Replacing the song audio without uploading new stem data clears old stems.
      if (assets.audio && !songStemSources.length) stemsDeclaration = null;
      if (stemsDeclaration && typeof stemsDeclaration === "object" && !Array.isArray(stemsDeclaration)) {
        if (stemsDeclaration.origin === "rb-mogg") {
          const { validateStemMap } = await import("../shared/realStems.js");
          const map = validateStemMap(stemsDeclaration.map);
          const sourceRecord = songStemSources.find((source) => source.key === "source");
          let sourceName = typeof stemsDeclaration.source === "string" ? stemsDeclaration.source : "";
          if (sourceRecord) {
            sourceName = roleScopedName("stem", sourceRecord.asset, sourceRecord.name || "source.ogg", ".ogg");
            stemWrites.push({ name: sourceName, asset: sourceRecord.asset });
          } else {
            const existingSource = existing?.assets?.stems?.origin === "rb-mogg" ? existing.assets.stems.source : "";
            if (!existingSource) throw new Error("RB stem source asset is missing.");
            if (sourceName && sourceName !== existingSource) {
              throw new Error("RB stem source can't change without uploading it.");
            }
            sourceName = existingSource;
          }
          mergedStems = { origin: "rb-mogg", source: sourceName, map };
        } else if (stemsDeclaration.origin === "folder-import") {
          const { REAL_STEM_KEYS } = await import("../shared/realStems.js");
          if (!isPlainObject(stemsDeclaration.stems)) throw new Error("Folder stem files must be an object.");
          const stemsOut = {};
          for (const [key, entries] of Object.entries(stemsDeclaration.stems)) {
            if (!REAL_STEM_KEYS.includes(key)) throw new Error(`Unknown stem key ${key}.`);
            if (!Array.isArray(entries) || !entries.length) throw new Error(`Stem ${key} must list at least one file.`);
            stemsOut[key] = [];
            for (let index = 0; index < entries.length; index += 1) {
              const entry = entries[index] && typeof entries[index] === "object" ? entries[index] : {};
              const sourceRecord = songStemSources.find((source) => source.key === key && Number(source.index) === index);
              let fileName = typeof entry.file === "string" ? entry.file : "";
              if (sourceRecord) {
                fileName = roleScopedName("stem", sourceRecord.asset, sourceRecord.name || entry.name || `${key}.ogg`, ".ogg");
                stemWrites.push({ name: fileName, asset: sourceRecord.asset });
              } else {
                const prior = existing?.assets?.stems?.origin === "folder-import"
                  ? existing.assets.stems.stems?.[key]?.[index]?.file
                  : "";
                if (!prior) throw new Error(`Stem ${key} is missing its file.`);
                if (fileName && fileName !== prior) {
                  throw new Error(`Stem ${key} can't change without uploading it.`);
                }
                fileName = prior;
              }
              if (!fileName) throw new Error(`Stem ${key} is missing its file.`);
              stemsOut[key].push({
                file: fileName,
                name: typeof entry.name === "string" && entry.name.trim() ? entry.name : path.basename(fileName),
              });
            }
          }
          mergedStems = { origin: "folder-import", stems: stemsOut };
        } else {
          throw new Error("Unknown stored stem origin.");
        }
      }
    }
    for (const write of stemWrites) {
      await writeAsset(stage, write.name, write.asset, "audio", assertIdentity);
    }
    const mergedAssets = {
      audio: assets.audio
        ? names.audioFile
        : existing?.assets?.audio || record.assets?.audio || null,
      albumArt: assets.albumArt
        ? names.albumFile
        : clearAlbumArt ? null : existing?.assets?.albumArt || record.assets?.albumArt || null,
      background: assets.background
        ? {
            type: assets.background.type || record.assets?.background?.type || "image",
            file: names.bgFile,
          }
        : clearBackground ? null : existing?.assets?.background || record.assets?.background || null,
      ...(mergedStems ? { stems: mergedStems } : {}),
    };
    const manifest = {
      ...(existing || {}),
      ...record,
      id,
      assets: mergedAssets,
      chart: { file: chartFile },
    };

    const retained = new Set([
      chartFile,
      mergedAssets.audio,
      mergedAssets.albumArt,
      mergedAssets.background?.file,
      ...stemDeclaredFiles(mergedStems),
    ].filter(Boolean));
    const existingStemFiles = stemDeclaredFiles(existing?.assets?.stems);
    const superseded = [
      assets.audio ? existing?.assets?.audio : "",
      assets.albumArt || clearAlbumArt ? existing?.assets?.albumArt : "",
      assets.background || clearBackground ? existing?.assets?.background?.file : "",
      ...(existingStemFiles.length && (
        requestedStems === null ||
        requestedStems !== undefined ||
        assets.audio ||
        stemWrites.length
      ) ? existingStemFiles : []),
    ].filter((name) => name && !retained.has(name));
    for (const oldName of new Set(superseded)) {
      await assertIdentity();
      await fs.rm(path.join(stage, strictFileName(oldName, "superseded media asset")), {
        force: true,
      });
    }

    await validateManifestStructure(manifest, id);
    await atomicWrite(
      path.join(stage, MANIFEST_NAME),
      JSON.stringify(manifest, null, 2),
      assertIdentity
    );
    await validateManifest(stage, manifest, id);
    await syncStagedExport(stage, linked);
    await options.beforePromote?.();
    await promoteStagedProject({
      root,
      rootState,
      candidate,
      expectedProject,
      stageState,
      backup,
      beforeStagePromote: options.beforeStagePromote,
    });
    stageState = null;
    return manifest;
  } finally {
    if (stageState) {
      let currentStage = null;
      try {
        currentStage = await directoryState(root, stage, { allowMissing: true });
      } catch {
        // A replaced work path is never recursively removed.
      }
      if (sameDirectoryState(currentStage, stageState)) {
        await retryWindowsTransient(() => fs.rm(stage, { recursive: true, force: true }), {
          verify: async () => {
            const now = await directoryState(root, stage, { allowMissing: true }).catch(() => null);
            if (now && !sameDirectoryState(now, stageState)) {
              throw new Error("Project staging directory changed during cleanup.");
            }
          },
        });
      }
    }
  }
}

async function canonicalProjectRoot(context, { create = false } = {}) {
  const root = getLibraryRoot(context);
  if (create) await fs.mkdir(root, { recursive: true });
  const stat = await fs.lstat(root);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error("Projects root must be a real directory.");
  }
  return fs.realpath(root);
}

async function canonicalProjectDir(context, id, { create = false } = {}) {
  const root = await canonicalProjectRoot(context, { create });
  const candidate = path.join(root, safeSongId(id));
  let stat;
  try {
    stat = await fs.lstat(candidate);
  } catch (err) {
    if (!create || err?.code !== "ENOENT") throw err;
    await fs.mkdir(candidate);
    stat = await fs.lstat(candidate);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error("Project storage must be a real directory.");
  }
  const canonicalDir = await fs.realpath(candidate);
  if (!isStrictChild(root, canonicalDir) || path.dirname(canonicalDir) !== root) {
    throw new Error("Project storage is outside the configured projects folder.");
  }
  return canonicalDir;
}

async function canonicalProjectFile(projectDir, fileName, label = "project asset") {
  const name = strictFileName(fileName, label);
  const candidate = path.join(projectDir, name);
  const stat = await fs.lstat(candidate);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`${label} must be a real file.`);
  }
  const canonicalPath = await fs.realpath(candidate);
  if (path.dirname(canonicalPath) !== projectDir) {
    throw new Error(`${label} is outside its project directory.`);
  }
  return { path: canonicalPath, name, stat };
}

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function declaredFileName(value, label) {
  const name = strictFileName(value, label);
  if (safeFileName(name, "asset.bin") !== name) {
    throw new Error(`${label} is not a platform-safe file name.`);
  }
  return name;
}

function declaredMediaName(value, role, label) {
  if (typeof value !== "string") throw new Error(`${label} must be a file name.`);
  const name = declaredFileName(value, label);
  const ext = path.extname(name).toLowerCase();
  if (ext !== ".bin" && !ROLE_POLICY[role].extensions.has(ext)) {
    throw new Error(`${label} has an unsupported file type.`);
  }
  return name;
}

async function validateManifestStructure(manifest, expectedId) {
  if (!isPlainObject(manifest)) throw new Error("Project manifest must be a plain object.");
  if (typeof manifest.id !== "string" || manifest.id !== expectedId || !SAFE_ID_RE.test(manifest.id)) {
    throw new Error("Project manifest id does not match its directory.");
  }

  let chartFile = "";
  if (manifest.chart != null) {
    if (!isPlainObject(manifest.chart)) throw new Error("Project chart declaration must be an object.");
    if (manifest.chart.file != null) {
      if (typeof manifest.chart.file !== "string") {
        throw new Error("Chart asset must be a file name.");
      }
      chartFile = declaredFileName(manifest.chart.file, "chart file");
      if (path.extname(chartFile).toLowerCase() !== ".chart") {
        throw new Error("Chart asset must use the .chart file type.");
      }
    }
    if (manifest.chart.text != null && typeof manifest.chart.text !== "string") {
      throw new Error("Inline chart data must be text.");
    }
  }

  const assets = manifest.assets == null ? {} : manifest.assets;
  if (!isPlainObject(assets)) throw new Error("Project media declaration must be an object.");
  const audio = assets.audio == null
    ? ""
    : declaredMediaName(assets.audio, "audio", "audio asset");
  const albumArt = assets.albumArt == null
    ? ""
    : declaredMediaName(assets.albumArt, "albumArt", "album art asset");
  let background = null;
  if (assets.background != null) {
    if (!isPlainObject(assets.background)) {
      throw new Error("Background asset declaration must be an object.");
    }
    if (assets.background.type !== "image" && assets.background.type !== "video") {
      throw new Error("Background asset type must be image or video.");
    }
    const role = assets.background.type === "video"
      ? "background-video"
      : "background-image";
    background = {
      type: assets.background.type,
      file: declaredMediaName(assets.background.file, role, "background asset"),
    };
  }
  let stems = null;
  if (assets.stems != null) {
    if (!isPlainObject(assets.stems)) throw new Error("Stem declaration must be an object.");
    if (assets.stems.origin === "rb-mogg") {
      if (typeof assets.stems.source !== "string") throw new Error("RB stem source must be a file name.");
      const source = declaredMediaName(assets.stems.source, "audio", "stem source asset");
      const { validateStemMap } = await import("../shared/realStems.js");
      const map = validateStemMap(assets.stems.map);
      stems = { origin: "rb-mogg", source, map };
    } else if (assets.stems.origin === "folder-import") {
      if (!isPlainObject(assets.stems.stems)) throw new Error("Folder stem files must be an object.");
      const { REAL_STEM_KEYS } = await import("../shared/realStems.js");
      const stemEntries = {};
      const seenFiles = new Set();
      for (const [key, entries] of Object.entries(assets.stems.stems)) {
        if (!REAL_STEM_KEYS.includes(key)) throw new Error(`Unknown stem key ${key}.`);
        if (!Array.isArray(entries) || !entries.length) throw new Error(`Stem ${key} must list at least one file.`);
        stemEntries[key] = [];
        for (const entry of entries) {
          if (!isPlainObject(entry)) throw new Error(`Stem ${key} file declaration must be an object.`);
          const file = declaredMediaName(entry.file, "audio", `stem ${key} file`);
          if (seenFiles.has(file)) throw new Error("Stem files must be unique.");
          seenFiles.add(file);
          const name = entry.name == null ? path.basename(file) : String(entry.name).trim();
          if (!name || path.basename(name) !== name) throw new Error(`Stem ${key} has an invalid file name.`);
          stemEntries[key].push({ file, name });
        }
      }
      if (!Object.keys(stemEntries).length) throw new Error("Stored folder stems are empty.");
      stems = { origin: "folder-import", stems: stemEntries };
    } else {
      throw new Error("Unknown stored stem origin.");
    }
  }
  return { chartFile, audio, albumArt, background, stems };
}

async function validateManifestFiles(dir, declarations, manifest) {
  if (declarations.chartFile) {
    await canonicalProjectFile(dir, declarations.chartFile, "chart file");
  } else if (typeof manifest.chart?.text !== "string") {
    throw new Error("Project manifest has no chart data.");
  }
  if (declarations.audio) {
    await canonicalProjectFile(dir, declarations.audio, "audio asset");
  }
  if (declarations.albumArt) {
    await canonicalProjectFile(dir, declarations.albumArt, "album art asset");
  }
  if (declarations.background?.file) {
    await canonicalProjectFile(dir, declarations.background.file, "background asset");
  }
  if (declarations.stems) {
    const stemFiles = declarations.stems.origin === "rb-mogg"
      ? [declarations.stems.source]
      : Object.values(declarations.stems.stems).flatMap((entries) => entries.map((entry) => entry.file));
    for (const file of stemFiles) {
      await canonicalProjectFile(dir, file, "stem asset");
    }
  }
}

async function validateManifest(dir, manifest, expectedId = path.basename(dir)) {
  const declarations = await validateManifestStructure(manifest, expectedId);
  await validateManifestFiles(dir, declarations, manifest);
  return manifest;
}

async function readManifest(dir, expectedId = path.basename(dir)) {
  const manifestFile = await canonicalProjectFile(dir, MANIFEST_NAME, "project manifest");
  const raw = await fs.readFile(manifestFile.path, "utf8");
  let manifest;
  try {
    manifest = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Project manifest is not valid JSON: ${err.message}`);
  }
  return validateManifest(dir, manifest, expectedId);
}

// A save swaps its staged copy in by moving the project folder to a backup
// first (projectWorkPath). A process that died between the two moves leaves
// the project only in its backup, and a stage it never moved in. The first
// listing moves such a backup back and removes those stages. Folders of a
// process still running are left alone, and nothing is followed through a link.
const WORK_FOLDER_RE = /^\.([a-zA-Z0-9_-]+)\.autochart-(stage|backup|export)-(\d+)-[0-9a-f-]{36}$/;
const recoveredRoots = new Map();

function processRunning(pid) {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

async function realFolder(folder) {
  try {
    const stat = await fs.lstat(folder);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch (err) {
    if (err?.code === "ENOENT") return false;
    throw err;
  }
}

async function recoverInterruptedSaves(context, root) {
  const entries = await fs.readdir(root, { withFileTypes: true });
  const leftovers = entries
    .map((ent) => ({ ent, match: WORK_FOLDER_RE.exec(ent.name) }))
    .filter(({ ent, match }) => match && ent.isDirectory() && !processRunning(Number(match[3])))
    .map(({ ent, match }) => ({ folder: path.join(root, ent.name), id: match[1], kind: match[2] }))
    .filter(({ folder }) => isStrictChild(root, folder) && path.dirname(folder) === root);
  for (const { folder, id } of leftovers.filter((item) => item.kind === "backup")) {
    await serializeProjectWrite(context, id, async () => {
      const project = path.join(root, id);
      if (!(await realFolder(folder)) || await folderState(project)) return;
      let backupState;
      try {
        backupState = await directoryState(root, folder);
      } catch {
        return;
      }
      await retryWindowsTransient(() => fs.rename(folder, project), {
        verify: async () => {
          if (!(await realFolder(folder))) {
            throw new Error(`Interrupted save backup changed before recovery: ${id}`);
          }
          const currentBackup = await directoryState(root, folder);
          if (!sameDirectoryState(currentBackup, backupState)) {
            throw new Error(`Interrupted save backup changed before recovery: ${id}`);
          }
          if (await folderState(project)) {
            throw new Error(`Project appeared before interrupted save recovery: ${id}`);
          }
        },
      });
      if (!sameInode(await folderState(project), backupState)) {
        throw new Error(`Recovered project changed before verification: ${id}`);
      }
      await syncDirectory(root);
      console.warn(`[library] Restored project ${id} from an interrupted save.`);
    });
  }
  for (const { folder, id } of leftovers.filter((item) => item.kind === "stage" || item.kind === "export")) {
    await serializeProjectWrite(context, id, async () => {
      if (!(await realFolder(folder))) return;
      const state = await directoryState(root, folder).catch(() => null);
      if (!state) return;
      await retryWindowsTransient(() => fs.rm(folder, { recursive: true, force: true }), {
        verify: async () => {
          if (!(await realFolder(folder))) return;
          if (!sameDirectoryState(await directoryState(root, folder), state)) {
            throw new Error(`Interrupted save staging directory changed before cleanup: ${id}`);
          }
        },
      });
      if (await realFolder(folder)) {
        throw new Error(`Interrupted save staging directory remained after cleanup: ${id}`);
      }
    });
  }
}

// Once per projects folder in this process; a failed pass is tried again.
function recoverInterruptedSavesOnce(context, root) {
  if (!recoveredRoots.has(root)) {
    const pass = recoverInterruptedSaves(context, root);
    recoveredRoots.set(root, pass);
    pass.catch((err) => {
      recoveredRoots.delete(root);
      console.error(`[library] Could not recover interrupted saves: ${err.message || err}`);
    });
  }
  return recoveredRoots.get(root).catch(() => {});
}

async function listSongs(context) {
  const root = await canonicalProjectRoot(context, { create: true });
  await recoverInterruptedSavesOnce(context, root);
  const entries = await fs.readdir(root, { withFileTypes: true });
  const results = await Promise.all(entries
    .filter((ent) => ent.isDirectory() && SAFE_ID_RE.test(ent.name))
    .map(async (ent) => {
      try {
        return await withProjectRead(context, ent.name, async () =>
          readManifest(await canonicalProjectDir(context, ent.name)));
      } catch {
        return null; /* skip corrupt or unsafe project folders */
      }
    }));
  const records = results.filter(Boolean);
  return records.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

// The library page's listing: every project without its takes' charts, its
// parts' takes and its stems' details (shared/librarySummary.js), which are
// nearly all of a manifest's size and would otherwise cross IPC on every
// visit. Projects are read in full when opened, exported or saved.
// Listings are kept by project folder while its song.json is unchanged.
const summaryCache = new Map();

function forgetSummary(id) {
  let name;
  try {
    name = safeSongId(id);
  } catch {
    return;
  }
  for (const key of summaryCache.keys()) if (path.basename(key) === name) summaryCache.delete(key);
}

// `coverUrl(id, fileName, revision)` gives each listing its album art's URL.
async function listSongSummaries(context, { coverUrl = null } = {}) {
  const { chartTimingKey } = await import("../shared/timingSignature.js");
  const { librarySummary } = await import("../shared/librarySummary.js");
  const root = await canonicalProjectRoot(context, { create: true });
  await recoverInterruptedSavesOnce(context, root);
  const entries = await fs.readdir(root, { withFileTypes: true });
  const seen = new Set();
  const results = await Promise.all(entries
    .filter((ent) => ent.isDirectory() && SAFE_ID_RE.test(ent.name))
    .map(async (ent) => {
      try {
        return await withProjectRead(context, ent.name, async () => {
          const dir = await canonicalProjectDir(context, ent.name);
          seen.add(dir);
          const stat = await fs.lstat(path.join(dir, MANIFEST_NAME));
          const cached = summaryCache.get(dir);
          if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size && cached.ino === stat.ino) return cached;
          const manifest = await readManifest(dir);
          let cover = null;
          if (manifest.assets?.albumArt) {
            try {
              const art = await mediaAssetIn(dir, manifest, manifest.assets.albumArt, "albumArt");
              cover = { name: art.name, revision: `${art.size}-${art.lastModified}` };
            } catch {
              /* the Library asks for it on its own */
            }
          }
          const entry = { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino, summary: librarySummary(manifest, chartTimingKey), cover };
          summaryCache.set(dir, entry);
          return entry;
        });
      } catch {
        return null; /* skip corrupt or unsafe project folders */
      }
    }));
  for (const key of summaryCache.keys()) {
    if (path.dirname(key) === root && !seen.has(key)) summaryCache.delete(key);
  }
  return results
    .filter(Boolean)
    .map(({ summary, cover }) => (cover && coverUrl ? { ...summary, coverUrl: coverUrl(summary.id, cover.name, cover.revision) } : summary))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

function getSong(context, id) {
  // Saves replace the complete project directory. Queue reads with writes so a
  // renderer cannot see the short backup/promotion gap or a mixed manifest/chart.
  return serializeProjectWrite(context, id, () => getSongUnlocked(context, id));
}

async function getSongUnlocked(context, id) {
  const dir = await canonicalProjectDir(context, id);
  const manifest = await readManifest(dir);
  if (manifest.chart?.file != null) strictFileName(manifest.chart.file, "chart file");
  let chartText = "";
  if (typeof manifest.chart?.text === "string") {
    chartText = manifest.chart.text;
  } else {
    const chartFileName = manifest.chart?.file || CHART_NAME;
    try {
      const chartFile = await canonicalProjectFile(dir, chartFileName, "chart file");
      chartText = await fs.readFile(chartFile.path, "utf8");
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
  }
  return { ...manifest, chart: { ...manifest.chart, text: chartText } };
}

async function getProjectDeletionDetails(context, id) {
  const canonicalDir = await canonicalProjectDir(context, id);
  const manifest = await readManifest(canonicalDir);
  return {
    id: safeSongId(id),
    title: String(manifest.meta?.title || manifest.title || id),
    path: canonicalDir,
    disposition: "trash",
  };
}

async function assetUrl(context, id, fileName) {
  const source = await getMediaAssetSource(context, id, fileName);
  return pathToFileURL(source.path).href;
}

async function readAssetBuffer(context, id, fileName) {
  const source = await getMediaAssetSource(context, id, fileName);
  return typeof source.withRead === "function"
    ? source.withRead(() => fs.readFile(source.path))
    : fs.readFile(source.path);
}

async function getAssetSource(context, id, fileName) {
  const asset = await getMediaAssetSource(context, id, fileName, "audio");
  return {
    path: asset.path,
    name: asset.name,
    size: asset.size,
    lastModified: asset.lastModified,
  };
}

async function getMediaAssetSource(context, id, fileName, expectedRole = "") {
  // A bad name is refused before anything in the project is read. The lookup
  // shares the project barrier with saves so it never sees the swap gap.
  strictFileName(fileName, "project media asset");
  return withProjectRead(context, id, async () => {
    const projectDir = await canonicalProjectDir(context, id);
    const source = await mediaAssetIn(projectDir, await readManifest(projectDir), fileName, expectedRole);
    Object.defineProperties(source, {
      withRead: {
        enumerable: false,
        value: (operation) => withProjectRead(context, id, operation),
      },
      acceptIdentity: {
        enumerable: false,
        value: (expected, current) => {
          const resolved = path.resolve(source.path);
          if (path.dirname(resolved) !== projectDir) return false;
          return acceptCopiedMediaIdentity(source.path, expected, current);
        },
      },
    });
    return source;
  });
}

async function mediaAssetIn(projectDir, manifest, fileName, expectedRole = "") {
  const name = strictFileName(fileName, "project media asset");
  const declared = [
    manifest.assets?.audio
      ? { name: manifest.assets.audio, role: "audio" }
      : null,
    manifest.assets?.albumArt
      ? { name: manifest.assets.albumArt, role: "albumArt" }
      : null,
    manifest.assets?.background?.file
      ? {
          name: manifest.assets.background.file,
          role: manifest.assets.background.type === "video"
            ? "background-video"
            : "background-image",
        }
      : null,
    ...stemDeclaredFiles(manifest.assets?.stems).map((name) => ({ name, role: "audio" })),
  ].filter(Boolean);
  const match = declared.find((item) => item.name === name);
  if (!match || (expectedRole && match.role !== expectedRole)) {
    throw new Error("Media file is not a declared project asset.");
  }
  const asset = await canonicalProjectFile(projectDir, name, "project media asset");
  const legacyBinFallback = {
    audio: { name: "legacy.ogg", mime: "audio/ogg" },
    albumArt: { name: "legacy.png", mime: "image/png" },
    "background-image": { name: "legacy.png", mime: "image/png" },
    "background-video": { name: "legacy.mp4", mime: "video/mp4" },
  }[match.role];
  const legacyBin = path.extname(asset.name).toLowerCase() === ".bin";
  const mime = legacyBin
    ? legacyBinFallback.mime
    : mimeFromMediaFileName(asset.name);
  assertMediaAssetMetadata(match.role, {
    // Schema v1/v2 manifests could use role-scoped *.bin names. They are safe
    // only after the manifest declaration check above; new selected *.bin
    // imports remain rejected by the main-process policy.
    name: legacyBin ? legacyBinFallback.name : asset.name,
    mime,
    size: asset.stat.size,
  });
  return {
    path: asset.path,
    name: asset.name,
    mime,
    size: asset.stat.size,
    lastModified: asset.stat.mtimeMs,
    device: asset.stat.dev,
    inode: asset.stat.ino,
    role: match.role,
  };
}

function cloneHeroBackgroundName(bg) {
  const file = String(bg?.file || "").toLowerCase();
  const type = bg?.type || "image";
  if (type === "video") {
    return "video.webm";
  }
  if (/\.(jpe?g|webp|gif)$/.test(file)) return "background.jpg";
  return "background.png";
}

function cloneHeroAlbumName(file) {
  file = String(file || "").toLowerCase();
  if (/\.(jpe?g|webp|gif)$/.test(file)) return "album.jpg";
  return "album.png";
}


function runFfmpeg(args) {
  const bin = resolveFfmpegPath();
  return new Promise((resolve, reject) => {
    const child = spawn(bin, ["-hide_banner", "-loglevel", "error", ...args], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 8000) stderr = stderr.slice(-8000);
    });
    child.on("error", (err) => {
      if (err.code === "ENOENT") {
        reject(new Error("ffmpeg is required to convert export media. Install ffmpeg or repair the Autochart installation."));
      } else {
        reject(err);
      }
    });
    child.on("close", (code) => {
      if (code === 0) resolve();
      else {
        const input = args[args.indexOf("-i") + 1];
        const name = path.basename(input || "media");
        const error = new Error(
          `Could not convert "${name}" for Clone Hero / YARG. ` +
          "The file may be damaged or use an unsupported media format. Try replacing it."
        );
        // Keep codec diagnostics for logs and the legacy Vorbis fallback,
        // without putting pages of FFmpeg output into the UI's error message.
        error.stderr = stderr.trim();
        console.error(`[export] FFmpeg failed (${code}): ${error.stderr}`);
        reject(error);
      }
    });
  });
}

async function writeCloneHeroAudioFile(
  src,
  destDir,
  destName,
  sourceFileName,
  cacheDir,
  leadInSilenceMs = 0,
  { quality = 5, cachePrefix = "song" } = {},
) {
  const dest = path.join(destDir, destName);
  if (isOggAudioAsset(sourceFileName) && !leadInSilenceMs) {
    await fs.copyFile(src, dest, COPYFILE_FICLONE);
    return;
  }
  // Lead-in silence goes in front the way the engine pads its analysis audio
  // (engineManager.cjs applySourceTransform), with the bundled FFmpeg's filters.
  const audio = leadInSilenceMs
    ? [
        "-filter_complex",
        `anullsrc=channel_layout=stereo:sample_rate=48000:d=${leadInSilenceMs / 1000}[s];` +
          "[0:a:0]aresample=48000,aformat=channel_layouts=stereo,asetpts=PTS-STARTPTS[a];[s][a]concat=n=2:v=0:a=1[out]",
        "-map",
        "[out]",
      ]
    : ["-map", "0:a:0", "-vn"];
  const variant = leadInSilenceMs ? `-lead-in-${leadInSilenceMs}` : "";
  const q = Number.isFinite(Number(quality)) ? Number(quality) : 5;
  const cachePath = await cachePathForSource(
    cacheDir,
    src,
    cachePrefix,
    ".ogg",
    `ogg-vorbis-q${q}-v1${variant}${cachePrefix === "song" ? "" : `-${destName}`}`,
  );
  try {
    await copyCachedOrTranscode({
      cachePath,
      dest,
      args: ["-y", "-i", src, ...audio, "-c:a", "libvorbis", "-q:a", String(q)],
    });
  } catch (err) {
    if (!/Unknown encoder 'libvorbis'|Encoder not found/i.test(String(err?.stderr || err?.message || ""))) throw err;
    const fallbackCachePath = await cachePathForSource(
      cacheDir,
      src,
      cachePrefix,
      ".ogg",
      `ogg-vorbis-native-q${q}-v1${variant}${cachePrefix === "song" ? "" : `-${destName}`}`,
    );
    await copyCachedOrTranscode({
      cachePath: fallbackCachePath,
      dest,
      args: ["-y", "-i", src, ...audio, "-ac", "2", "-c:a", "vorbis", "-strict", "-2", "-q:a", String(q)],
    });
  }
}

async function writeCloneHeroAudio(src, destDir, sourceFileName, cacheDir, leadInSilenceMs = 0) {
  await writeCloneHeroAudioFile(src, destDir, "song.ogg", sourceFileName, cacheDir, leadInSilenceMs);
}

function folderStemDestBase(key, entries, index, entry) {
  if (key === "backing" || key === "other") return entries.length === 1 ? "song" : `song_${index + 1}`;
  const originalBase = path.basename(String(entry?.name || "").replace(/\.[^.]+$/, "")).toLowerCase();
  if (/^(?:drums|vocals)_\d+$/.test(originalBase)) return originalBase;
  if (entries.length === 1) return key;
  return `${key}_${index + 1}`;
}

async function writeStoredRealStems({ song, internalDir, stageDir, cacheDir, leadInSilenceMs }) {
  const declaration = song.assets?.stems;
  if (!declaration) return null;
  if (declaration.origin === "rb-mogg") {
    const { writeRbRealStems } = require("./realStemExport.cjs");
    const sourceAsset = await canonicalProjectFile(internalDir, declaration.source, "stem source asset");
    if (!song.assets?.audio) throw new Error("Add song audio before exporting to Clone Hero / YARG.");
    const mixAsset = await canonicalProjectFile(internalDir, song.assets.audio, "audio asset");
    const result = await writeRbRealStems({
      sourceOggPath: sourceAsset.path,
      mixPath: mixAsset.path,
      stemMap: declaration.map,
      stageDir,
      leadInSilenceMs,
    });
    return {
      files: result.files,
      stems: result.stems,
      realStems: Object.keys(declaration.map.stems || {}),
    };
  }
  if (declaration.origin === "folder-import") {
    const files = [];
    const stems = [];
    let wroteSong = false;
    const usedNames = new Set();
    for (const [key, entries] of Object.entries(declaration.stems || {})) {
      for (let index = 0; index < entries.length; index += 1) {
        const entry = entries[index];
        const source = await canonicalProjectFile(internalDir, entry.file, "stem asset");
        let destBase = folderStemDestBase(key, entries, index, entry);
        if (usedNames.has(destBase)) destBase = `${destBase}_${index + 1}`;
        usedNames.add(destBase);
        const destName = `${destBase}.ogg`;
        await writeCloneHeroAudioFile(
          source.path,
          stageDir,
          destName,
          entry.name || source.name,
          cacheDir,
          leadInSilenceMs,
          { quality: 5, cachePrefix: "realstem" },
        );
        files.push(destName);
        if (destBase === "song") wroteSong = true;
      }
      if (!["backing", "other"].includes(key)) stems.push(key);
    }
    if (!wroteSong) {
      // With no backing song.ogg everything audible is in the kept stems, so
      // the rest is silence of the song's length (plus any lead-in).
      const { countDecodedFrames, writeSilentOgg } = require("./realStemExport.cjs");
      const audioAsset = song.assets?.audio
        ? await canonicalProjectFile(internalDir, song.assets.audio, "audio asset")
        : null;
      if (audioAsset) {
        const sampleRate = 48000;
        const frames = await countDecodedFrames(audioAsset.path, sampleRate);
        const leadInFrames = Math.max(0, Math.round(((Number(leadInSilenceMs) || 0) / 1000) * sampleRate));
        await writeSilentOgg({ dest: path.join(stageDir, "song.ogg"), frames, sampleRate, leadInFrames });
        files.push("song.ogg");
      }
    }
    return {
      files,
      stems,
      realStems: Object.keys(declaration.stems || {}),
    };
  }
  return null;
}

async function writeCloneHeroBackground(src, destDir, bg, cacheDir) {
  const destName = cloneHeroBackgroundName(bg);
  const dest = path.join(destDir, destName);
  if (bg?.type === "video") {
    const variant = "webm-vp8-w854-b1200k-cpu8-v1";
    const cachePath = await cachePathForSource(cacheDir, src, "video", ".webm", variant);
    await copyCachedOrTranscode({
      cachePath,
      dest,
      args: [
        "-y",
        "-i",
        src,
        "-map",
        "0:v:0",
        "-an",
        "-vf",
        "scale='min(854,iw)':-2",
        "-c:v",
        "libvpx",
        "-deadline",
        "realtime",
        "-cpu-used",
        "8",
        "-threads",
        "0",
        "-b:v",
        "1200k",
        "-pix_fmt",
        "yuv420p",
      ],
    });
    return;
  }
  await writeCloneHeroImage(src, dest, cacheDir);
}

async function writeCloneHeroImage(src, dest, cacheDir) {
  // Clone Hero supports PNG/JPEG, not the WebP/GIF accepted by our picker.
  // Preserve supported images; flatten other formats to their first frame.
  if (!/\.(webp|gif)$/i.test(src)) {
    await fs.copyFile(src, dest, COPYFILE_FICLONE);
    return;
  }
  const cachePath = await cachePathForSource(cacheDir, src, "image", ".jpg", "jpeg-first-frame-q2-v1");
  await copyCachedOrTranscode({
    cachePath,
    dest,
    args: ["-y", "-i", src, "-map", "0:v:0", "-frames:v", "1", "-c:v", "mjpeg", "-q:v", "2", "-pix_fmt", "yuvj420p", "-update", "1"],
  });
}

// Square album art the app prepared for the games (a wide cover cropped, or
// the generated cover). Anything that isn't a PNG/JPEG under its matching
// name is ignored and the saved cover is exported instead.
const PREPARED_ALBUM_MAX_BYTES = 16 * 1024 * 1024;
function preparedAlbumArt(albumArt) {
  if (!albumArt || !(albumArt.data instanceof Uint8Array)) return null;
  const data = Buffer.from(albumArt.data.buffer, albumArt.data.byteOffset, albumArt.data.byteLength);
  if (!data.length || data.length > PREPARED_ALBUM_MAX_BYTES) return null;
  const png = data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const jpeg = data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
  if (albumArt.name === "album.png" && png) return { name: "album.png", data };
  if (albumArt.name === "album.jpg" && jpeg) return { name: "album.jpg", data };
  return null;
}

function cloneHeroSongFolderName(song, { copy = false } = {}) {
  const title = String(song?.meta?.title || song?.id || "song").trim();
  const artist = String(song?.meta?.artist || "").trim();
  const base = artist && title ? `${artist} - ${title}` : title;
  return safeFolderName(copy ? `${base} (Autochart)` : base);
}

// File systems take names up to 255 bytes (Linux) or characters, and Windows
// whole paths up to 260, so a long title is cut before the ending.
const SNG_NAME_MAX_CHARS = 120;
const SNG_NAME_MAX_BYTES = 200;

function sngFileName(song, { copy = false, suffix = "" } = {}) {
  const ending = `${copy ? " (Autochart)" : ""}${suffix}`;
  let base = "";
  for (const character of cloneHeroSongFolderName(song)) {
    const next = base + character;
    if (next.length > SNG_NAME_MAX_CHARS || Buffer.byteLength(next) > SNG_NAME_MAX_BYTES) break;
    base = next;
  }
  return `${safeFolderName(base)}${ending}.sng`;
}

function folderPathValue(value) {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) return folderPathValue(value[0]);
  if (value && typeof value === "object") {
    if (Array.isArray(value.filePaths)) return folderPathValue(value.filePaths[0]);
    if (value.settings?.cloneHeroLibraryFolder != null) {
      return folderPathValue(value.settings.cloneHeroLibraryFolder);
    }
    for (const key of ["path", "filePath", "folderPath", "folder", "value"]) {
      if (typeof value[key] === "string") return value[key].trim();
    }
  }
  return "";
}

async function chartForExport(song, versionId, options = {}) {
  const versions = Array.isArray(song.versions) ? song.versions : [];
  const hasVersionCharts = versions.some((v) => v.chart?.text);
  const requested = versionId ? versions.find((v) => v.id === versionId) : null;
  if (versionId && !requested && hasVersionCharts) {
    throw new Error("Selected chart version not found.");
  }

  const activeId = song.settings?.activeVersionId;
  const active = activeId ? versions.find((v) => v.id === activeId) : null;
  const fallback = versions.find((v) => v.chart?.text);
  const version = requested || active || fallback || null;
  const chartText = version?.chart?.text || song.chart?.text || "";
  if (!chartText) throw new Error("Selected chart version has no notes.chart data.");

  const { exportChartMetadata } = await import("../shared/chartProvenance.js");
  const { withPartTracks } = await import("../shared/partTracks.js");
  const { versionLeadInMs } = await import("../shared/projectFile.js");
  // The drums and bass in their final slots join the chart.
  const merged = withPartTracks(chartText, song, versionLeadInMs(version));
  let exportText = merged.chartText;
  let filled = [];
  if (options.fillMissing === true) {
    const { fillMissingDifficulties } = await import("../shared/rbMidi.js");
    const filledResult = fillMissingDifficulties(exportText);
    exportText = filledResult.chartText;
    filled = filledResult.filled;
  }
  const metadata = exportChartMetadata(
    version ? { ...version, chart: { ...version.chart, text: exportText } } : { ...song, chart: { text: exportText } },
    song.meta, versions, merged.parts
  );
  return {
    chartText: metadata.chartText,
    parts: merged.parts,
    songMeta: metadata.meta,
    meta: version?.meta || {},
    versionId: version?.id || null,
    filled,
  };
}

// A regular file inside one of the engine cache roots, resolved; "" otherwise.
async function canonicalCacheFile(filePath, cacheRoots) {
  if (!filePath) return "";
  try {
    const stat = await fs.lstat(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) return "";
    const candidate = await fs.realpath(filePath);
    for (const cacheRoot of cacheRoots) {
      try {
        const canonicalRoot = await fs.realpath(cacheRoot);
        if (isInsidePath(canonicalRoot, candidate) && canonicalRoot !== candidate) return candidate;
      } catch {
        /* unavailable cache root */
      }
    }
  } catch {
    /* missing cache file */
  }
  return "";
}

// The take's separation as mel tables: [{ name, path }] for the export, so
// reopening the folder needn't separate the song again. Tables no longer in
// the cache are left out.
async function exportTables(song, version, cacheRoots, projectFile) {
  const tables = [];
  for (const { stemSet, path: tablesPath } of projectFile.exportableTables(song, version)) {
    const canonical = await canonicalCacheFile(tablesPath, cacheRoots);
    if (canonical) tables.push({ stemSet, name: projectFile.tablesFileName(stemSet), path: canonical });
  }
  return tables;
}

function isInsidePath(parent, child) {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative === "" || (relative && !relative.startsWith("..") && !path.isAbsolute(relative));
}
function siblingWorkPath(destDir, label) {
  const parent = path.dirname(path.resolve(destDir));
  const base = path.basename(path.resolve(destDir));
  return path.join(
    parent,
    `.${base}.autochart-${label}-${process.pid}-${crypto.randomUUID()}`
  );
}

async function exportDestinationState(destDir) {
  let stat;
  try {
    stat = await fs.lstat(destDir);
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`Export destination cannot be a symbolic link: ${destDir}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`Export destination must be a directory: ${destDir}`);
  }
  return {
    canonicalPath: await fs.realpath(destDir),
    device: stat.dev,
    inode: stat.ino,
  };
}

// Re-exporting replaces managed chart/audio/art files, which is only safe when
// the folder is a previous Autochart export. Refuse to clobber any other song.
async function assertReplaceableExportDestination(destDir) {
  const entries = await fs.readdir(destDir);
  const { isAutochartExportIni } = await import("../shared/exportIdentity.js");
  const managed = entries.filter((name) => isCloneHeroManagedAsset(name));
  if (managed.length === 0) return;
  const iniNames = managed.filter((name) => name.toLowerCase() === "song.ini");
  let owned = iniNames.length > 0;
  for (const name of iniNames) {
    const iniPath = path.join(destDir, name);
    const stat = await fs.lstat(iniPath);
    if (
      stat.isSymbolicLink() ||
      !stat.isFile() ||
      stat.size > 256 * 1024 ||
      !isAutochartExportIni(await fs.readFile(iniPath, "utf8"))
    ) {
      owned = false;
      break;
    }
  }
  if (owned) return;
  throw new Error(
    `"${path.basename(destDir)}" already contains a song that was not exported by Autochart ` +
    `(${managed.join(", ")}). Choose a different folder so those files are not replaced.`
  );
}

// Whether a folder in the songs folder is a song Autochart exported.
async function isAutochartSongFolder(folder) {
  try {
    if (!await exportDestinationState(folder)) return false;
    if (!(await fs.readdir(folder)).some((name) => name.toLowerCase() === "song.ini")) return false;
    await assertReplaceableExportDestination(folder);
    return true;
  } catch {
    return false;
  }
}

// Audio names an export writes that a folder export may leave in place.
const EXPORTED_TRACK_RE = /^(?:song|crowd)(?:_\d+)?\.ogg$/i;

// An export's autochart.json is read only up to this size.
const MAX_PROJECT_FILE_BYTES = 64 * 1024 * 1024;

// Whether a song folder is this project's own Autochart export.
async function isProjectFolder(folder, song) {
  try {
    if (!await isAutochartSongFolder(folder)) return false;
    const { isProjectExport } = await import("../shared/exportIdentity.js");
    const { PROJECT_FILE } = await import("../shared/projectFile.js");
    const entries = await fs.readdir(folder);
    // null: not there; "": there, but not readable as one.
    const read = async (wanted) => {
      const name = entries.find((entry) => entry.toLowerCase() === wanted);
      if (!name) return null;
      const file = path.join(folder, name);
      const stat = await fs.lstat(file);
      return stat.isFile() && stat.size <= MAX_PROJECT_FILE_BYTES ? fs.readFile(file, "utf8") : "";
    };
    return isProjectExport(song, { ini: await read("song.ini") ?? "", projectJson: await read(PROJECT_FILE) });
  } catch {
    return false;
  }
}

// A .sng's index, its metadata as song.ini text and whether this project
// exported it. Only its autochart.json is read, never the audio.
async function readProjectSng(file, song) {
  const { sngMetadataToIni, unmaskSngFile } = await import("../shared/sng.js");
  const { isAutochartExportIni, isProjectExport } = await import("../shared/exportIdentity.js");
  const { PROJECT_FILE } = await import("../shared/projectFile.js");
  let index = null;
  try {
    index = await readSngFileIndex(file);
  } catch (err) {
    if (err?.code) throw err;
  }
  const ini = index ? sngMetadataToIni(index.metadata) : "";
  if (!isAutochartExportIni(ini)) return { index, exported: false, own: false };
  const entry = index.files.find(({ name }) => name.toLowerCase() === PROJECT_FILE);
  let projectJson = entry ? "" : null;
  if (entry && entry.size <= MAX_PROJECT_FILE_BYTES) {
    const bytes = Buffer.alloc(entry.size);
    const handle = await fs.open(file, "r");
    try {
      for (let done = 0; done < bytes.length;) {
        const { bytesRead } = await handle.read(bytes, done, bytes.length - done, entry.offset + done);
        if (!bytesRead) throw new Error("Unexpected end of .sng file.");
        done += bytesRead;
      }
    } finally {
      await handle.close();
    }
    projectJson = unmaskSngFile(bytes, index.mask).toString("utf8");
  }
  return { index, exported: true, own: isProjectExport(song, { ini, projectJson }) };
}

// A .sng is replaced whole, so it has to be this project's export, with nothing
// added to it since.
async function assertOwnSng(file, song) {
  const { isProjectFileName } = await import("../shared/projectFile.js");
  const { index, exported, own } = await readProjectSng(file, song);
  const label = `"${path.basename(file)}"`;
  if (!exported) {
    throw new Error(`${label} is already there and was not exported by Autochart. Move or rename it, then try again.`);
  }
  if (!own) {
    throw new Error(`${label} is already there and holds a different song. Move or rename it, then try again.`);
  }
  const added = index.files.filter(({ name }) =>
    !isCloneHeroManagedAsset(name) && !isProjectFileName(name) && !EXPORTED_TRACK_RE.test(name));
  if (added.length) {
    throw new Error(`${label} has files that Autochart didn't add (${added.map(({ name }) => name).join(", ")}). Move or rename it, then try again.`);
  }
}

// This project's export, whether or not files were added to it.
async function isProjectSng(file, song) {
  try {
    return Boolean(await sngFileState(file)) && (await readProjectSng(file, song)).own;
  } catch {
    return false;
  }
}

async function isEmptyFolder(folder) {
  try {
    return (await fs.lstat(folder)).isDirectory() && (await fs.readdir(folder)).length === 0;
  } catch {
    return false;
  }
}

// The path in `parent` a save of this project goes to (shared/exportIdentity.js).
// `legacyName`: an older unnumbered folder name, updated if this project's.
async function exportTarget(parent, song, { format, copy = false, taken, legacyName = "" }) {
  const { numberedName, pickExportName } = await import("../shared/exportIdentity.js");
  let entries = [];
  try {
    entries = await fs.readdir(parent);
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  const sng = format === "sng";
  const nameFor = sng
    ? (n) => sngFileName(song, { copy, suffix: n > 1 ? ` (${n})` : "" })
    : (n) => numberedName(cloneHeroSongFolderName(song, { copy }), n);
  const picked = await pickExportName({
    entries,
    nameFors: [nameFor, ...(legacyName && !sng ? [(n) => (n === 1 ? legacyName : "")] : [])],
    isOwn: (name) => (sng ? isProjectSng : isProjectFolder)(path.join(parent, name), song),
    isFree: (name) => !sng && isEmptyFolder(path.join(parent, name)),
    taken,
  });
  return { ...picked, path: path.join(parent, picked.name) };
}

function sameDestinationState(expected, current) {
  if (!expected || !current) return expected === current;
  return (
    expected.canonicalPath === current.canonicalPath &&
    expected.device === current.device &&
    expected.inode === current.inode
  );
}


async function syncFile(filePath) {
  // Windows FlushFileBuffers requires write access; a read-only open returns EPERM.
  // Cloud folders such as OneDrive can still refuse fsync even with write access.
  const flags = process.platform === "win32" ? "r+" : "r";
  const handle = await retryWindowsTransient(() => fs.open(filePath, flags));
  try {
    await fsyncHandle(handle);
  } finally {
    await handle.close();
  }
}

async function syncStagedExport(stageDir, skip = new Set()) {
  const entries = await fs.readdir(stageDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isFile() && !skip.has(entry.name)) await syncFile(path.join(stageDir, entry.name));
  }
  await syncDirectory(stageDir);
}

async function promoteStagedExport(stage, destDir, expectedDestination, parentState) {
  const parent = path.dirname(path.resolve(destDir));
  const currentDestination = await exportDestinationState(destDir);
  if (!sameDestinationState(expectedDestination, currentDestination)) {
    throw new Error("Export destination changed while the replacement was being prepared.");
  }
  await swapStagedFolder({
    label: "Export",
    root: parent,
    assertRoot: async () => {
      if (!sameInode(await folderState(parent), parentState)) {
        throw new Error("Export folder changed during save.");
      }
    },
    inspect: (folder) => folderState(folder),
    destination: destDir,
    backup: siblingWorkPath(destDir, "backup"),
    stage,
    expected: currentDestination,
  });
}

/**
 * @param {string} userDataPath
 * @param {string} songId
 * @param {string} destDir
 */
// An export works from a snapshot of the project taken under its lock (the
// media and export cache linked, song.json and the chart copied), so a save
// during the export's FFmpeg step can't swap the folder from under it. The
// conversions it adds to the snapshot's export cache go back to the project
// after, under the lock again.
async function snapshotProjectForExport(context, id) {
  return serializeProjectWrite(context, id, async () => {
    const root = await canonicalProjectRoot(context);
    const dir = await canonicalProjectDir(context, id);
    const song = await getSongUnlocked(context, id);
    const work = projectWorkPath(root, id, "export");
    await fs.mkdir(work);
    try {
      await copyProjectContents(dir, work, song);
    } catch (err) {
      await fs.rm(work, { recursive: true, force: true });
      throw err;
    }
    return { song, dir: work };
  });
}

async function keepExportCache(context, id, snapshotDir) {
  const snapshotCache = path.join(snapshotDir, EXPORT_CACHE_NAME);
  let names;
  try {
    names = (await fs.readdir(snapshotCache, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && !entry.name.includes(".tmp-"))
      .map((entry) => entry.name);
  } catch (err) {
    if (err?.code === "ENOENT") return;
    throw err;
  }
  if (!names.length) return;
  await serializeProjectWrite(context, id, async () => {
    let dir;
    try {
      dir = await canonicalProjectDir(context, id);
    } catch {
      return; // The project went away during the export.
    }
    const cacheDir = path.join(dir, EXPORT_CACHE_NAME);
    await fs.mkdir(cacheDir, { recursive: true });
    for (const name of names) {
      const target = path.join(cacheDir, name);
      if (await fileExists(target)) continue;
      const tmp = `${target}.tmp-${process.pid}-${crypto.randomUUID()}`;
      try {
        await linkOrCopyFile(path.join(snapshotCache, name), tmp);
        await fs.rename(tmp, target);
      } finally {
        await fs.rm(tmp, { force: true });
      }
    }
  });
}

async function withExportSnapshot(context, songId, run) {
  const snapshot = await snapshotProjectForExport(context, songId);
  try {
    const result = await run(snapshot);
    try {
      await keepExportCache(context, songId, snapshot.dir);
    } catch (err) {
      console.warn(`[library] Could not keep the export's converted media: ${err.message || err}`);
    }
    return result;
  } finally {
    await retryWindowsTransient(() => fs.rm(snapshot.dir, { recursive: true, force: true }));
  }
}

async function exportSongToFolder(userDataPath, songId, destDir, options = {}) {
  return withExportSnapshot(userDataPath, songId, (snapshot) =>
    exportSnapshotToFolder(userDataPath, songId, snapshot, destDir, options));
}

// The song folder an export writes, as one .sng: exported next to the
// project's snapshot, then packed. `replace` says the user agreed to replace
// the file at destFile; without it only this song's own export is replaced.
async function exportSongToSng(userDataPath, songId, destFile, { replace = false, ...options } = {}) {
  const dest = path.resolve(destFile);
  await fs.mkdir(path.dirname(dest), { recursive: true });
  const existing = await sngFileState(dest);
  if (existing && !replace) await assertOwnSng(dest, await getSong(userDataPath, songId));
  return withExportSnapshot(userDataPath, songId, async (snapshot) => {
    const folder = path.join(snapshot.dir, "song-file");
    const out = await exportSnapshotToFolder(userDataPath, songId, snapshot, folder, options);
    await packSngFile(folder, dest, existing);
    return { ...out, path: dest, format: "sng" };
  });
}

async function exportSnapshotToFolder(userDataPath, songId, snapshot, destDir, options = {}) {
  const appUserDataPath = getUserDataPath(userDataPath);
  const internalDir = snapshot.dir;
  const exportCacheDir = path.join(internalDir, EXPORT_CACHE_NAME);
  const song = snapshot.song;
  const exportChart = await chartForExport(song, options.versionId);
  const bg = song.assets?.background;
  const backgroundName = bg?.file ? cloneHeroBackgroundName(bg) : "";
  const projectFile = await import("../shared/projectFile.js");
  const { buildSongIni } = await import("../shared/songIni.js");
  const exportVersion = (song.versions || []).find((v) => v.id === exportChart.versionId) || null;
  // The audio holds the longest lead-in any take was charted with, so the
  // project file can bring every take back; this take moves later by the rest.
  const takeLeadInMs = projectFile.versionLeadInMs(exportVersion || { meta: exportChart.meta });
  const leadInSilenceMs = projectFile.audioLeadInMs(song, exportVersion || { meta: exportChart.meta });
  const chartText = projectFile.delayChart(exportChart.chartText, leadInSilenceMs - takeLeadInMs).chartText;
  // Sung vocals make the chart a notes.mid; otherwise the words go in the .chart.
  const { exportNotesFile } = await import("../shared/vocalsExport.js");
  const notesFile = exportNotesFile(chartText, song, leadInSilenceMs);
  const analysisAudioPath = String(exportChart.meta?.analysisAudioPath || "");
  const configuredCacheFolder =
    userDataPath && typeof userDataPath === "object"
      ? String(userDataPath.cacheFolder || "")
      : "";
  const legacyCacheFolder =
    userDataPath && typeof userDataPath === "object"
      ? String(userDataPath.legacyCacheFolder || "")
      : "";
  const engineCacheRoots = [
    configuredCacheFolder ? path.join(configuredCacheFolder, "engine") : "",
    legacyCacheFolder ? path.join(legacyCacheFolder, "engine") : "",
    appUserDataPath ? path.join(appUserDataPath, "cache", "engine") : "",
  ].filter(Boolean);
  // The engine's analysis copy of the take's audio when it holds the export's
  // lead-in; otherwise (a take with less, or the copy left the cache) the
  // song's own audio, padded here.
  const canonicalAnalysisAudio = takeLeadInMs === leadInSilenceMs
    ? await canonicalCacheFile(analysisAudioPath, engineCacheRoots)
    : "";
  const audioAsset = !canonicalAnalysisAudio && song.assets?.audio
    ? await canonicalProjectFile(internalDir, song.assets.audio, "audio asset")
    : null;
  const audioSourcePath = canonicalAnalysisAudio || audioAsset?.path || "";
  const padAudioMs = canonicalAnalysisAudio ? 0 : leadInSilenceMs;
  if (!audioSourcePath) throw new Error("Add song audio before exporting to Clone Hero / YARG.");
  const preparedAlbum = preparedAlbumArt(options.albumArt);
  const albumAsset = !preparedAlbum && song.assets?.albumArt
    ? await canonicalProjectFile(internalDir, song.assets.albumArt, "album asset")
    : null;
  const backgroundAsset = bg?.file
    ? await canonicalProjectFile(internalDir, bg.file, "background asset")
    : null;
  const iniResources = {
    background: bg?.type === "video" ? "" : backgroundName,
    video: bg?.type === "video" ? backgroundName : "",
    // The exported audio has silence prepended, but the source video does not.
    // Clone Hero and YARG use negative values to delay video playback.
    videoStartTime: bg?.type === "video" && leadInSilenceMs > 0 ? -leadInSilenceMs : 0,
    proDrums: exportChart.parts.drums.difficulties.length > 0 && !exportChart.parts.drums.orange && !exportChart.parts.drums.fiveLane,
    fiveLane: Boolean(exportChart.parts.drums.fiveLane),
    // An imported song's preview start and tiers (shared/songIni.js).
    leadInMs: leadInSilenceMs,
    parts: exportChart.parts,
    chartText: exportChart.chartText,
    tiers: options.tiers,
    ...notesFile.ini,
  };
  const exportedDurationSec = Number(exportChart.meta?.durationSec) > 0
    ? Number(exportChart.meta.durationSec) + (leadInSilenceMs - takeLeadInMs) / 1000
    : Number(song.meta?.durationSec || 0) + leadInSilenceMs / 1000;
  const tables = await exportTables(song, exportVersion, engineCacheRoots, projectFile);
  // "Mute a part on a miss": the charted parts whose sound goes out as its
  // own stem file, when the separation the export's audio was made with can
  // provide them at the audio's lead-in. Otherwise the export is as before.
  let stemNames = [];
  const hasStoredRealStems = Boolean(song.assets?.stems);
  if (!hasStoredRealStems && options.exportStems) {
    const { chartedStems, separationLeadInMs } = await import("../shared/stemSplit.js");
    const separation = projectFile.separationForVersion(song, exportVersion, leadInSilenceMs);
    stemNames = separation && separationLeadInMs(separation) === leadInSilenceMs && tables.length
      ? chartedStems({ chartText, parts: exportChart.parts, sungVocals: notesFile.sungVocals === true })
      : [];
  }
  const resolvedDestDir = path.resolve(destDir);
  const parentDir = path.dirname(resolvedDestDir);
  const stageDir = siblingWorkPath(resolvedDestDir, "stage");
  await fs.mkdir(parentDir, { recursive: true });
  const parentState = await folderState(parentDir);
  const destinationState = await exportDestinationState(resolvedDestDir);
  // `ownOnly`: the save picked this folder as the project's own or a free one.
  const assertDestination = async () => {
    await assertReplaceableExportDestination(resolvedDestDir);
    if (options.ownOnly && !await isEmptyFolder(resolvedDestDir) && !await isProjectFolder(resolvedDestDir, song)) {
      throw new Error(`"${path.basename(resolvedDestDir)}" holds a different song. Try saving again.`);
    }
  };
  if (destinationState) await assertDestination();

  let stageState = null;
  let songStems = [];
  let realStemKeys = [];
  try {
    if (destinationState) {
      try {
        await fs.cp(resolvedDestDir, stageDir, {
          mode: COPYFILE_FICLONE,
          // Preserve user-added files, but skip assets this export replaces.
          // YARG resolves names case-insensitively and prefers MIDI over .chart.
          filter: async (source) => {
            const name = path.basename(source).toLowerCase();
            if (path.dirname(source) !== resolvedDestDir ||
                !(isCloneHeroManagedAsset(name) || projectFile.isProjectFileName(name))) return true;
            // A directory with a managed filename may contain user data. As with
            // the previous non-recursive removal, refuse to replace it.
            if ((await fs.lstat(source)).isDirectory()) {
              throw new Error(`Cannot replace export asset directory: ${path.basename(source)}`);
            }
            return false;
          },
          recursive: true,
          force: false,
          errorOnExist: true,
          dereference: false,
          verbatimSymlinks: true,
          preserveTimestamps: true,
        });
      } catch (copyError) {
        // cp creates the folder itself; keep its identity so a partial copy is still cleaned up.
        stageState = await folderState(stageDir);
        throw copyError;
      }
    } else {
      await fs.mkdir(stageDir);
    }
    stageState = await folderState(stageDir);
    await atomicWrite(path.join(stageDir, notesFile.name), notesFile.data);
    await atomicWrite(
      path.join(stageDir, "song.ini"),
      buildSongIni({ ...exportChart.songMeta, durationSec: exportedDurationSec }, iniResources)
    );

    if (audioSourcePath) {
      const realStems = song.assets?.stems
        ? await writeStoredRealStems({
            song,
            internalDir,
            stageDir,
            cacheDir: exportCacheDir,
            leadInSilenceMs,
          })
        : null;
      if (realStems) {
        songStems = realStems.stems || [];
        realStemKeys = realStems.realStems || [];
      } else {
        // Part stems replace song.ogg with the song minus them; anything the
        // split can't do falls back to the single file.
        const stemResult = stemNames.length
          ? await writeStemAudio({ audioSourcePath, padAudioMs, tables, stems: stemNames, stageDir })
          : null;
        if (!stemResult) {
          await writeCloneHeroAudio(audioSourcePath, stageDir, path.basename(audioSourcePath), exportCacheDir, padAudioMs);
        }
        songStems = stemResult?.stems || [];
      }
    }
    if (preparedAlbum) {
      await atomicWrite(path.join(stageDir, preparedAlbum.name), preparedAlbum.data);
    } else if (albumAsset) {
      await writeCloneHeroImage(albumAsset.path, path.join(stageDir, cloneHeroAlbumName(albumAsset.name)), exportCacheDir);
    }
    if (backgroundAsset) {
      await writeCloneHeroBackground(backgroundAsset.path, stageDir, bg, exportCacheDir);
    }
    // The project says which part stems the song audio leaves out, so
    // opening the folder adds them back.
    const projectJson = await projectFile.buildProjectFile(song, {
      version: exportVersion,
      chartText: notesFile.name === "notes.chart" ? notesFile.data : chartText,
      stemSets: tables.map((table) => table.stemSet),
      songStems,
      realStems: realStemKeys,
    });
    await atomicWrite(path.join(stageDir, projectFile.PROJECT_FILE), projectJson);
    for (const table of tables) {
      await atomicWrite(path.join(stageDir, table.name), await fs.readFile(table.path));
    }

    await syncStagedExport(stageDir);
    if (destinationState) await assertDestination();
    await promoteStagedExport(stageState, resolvedDestDir, destinationState, parentState);
    stageState = null;
  } finally {
    if (stageState) {
      let currentStage = null;
      try {
        currentStage = await folderState(stageDir);
      } catch {
        // A replaced work path is never recursively removed.
      }
      if (sameInode(currentStage, stageState)) {
        await retryWindowsTransient(() => fs.rm(stageDir, { recursive: true, force: true }), {
          verify: async () => {
            const now = await folderState(stageDir).catch(() => null);
            if (now && !sameInode(now, stageState)) {
              throw new Error("Export staging directory changed during cleanup.");
            }
          },
        });
      }
    }
  }

  return { path: resolvedDestDir, format: "clone-hero", songId, versionId: exportChart.versionId };
}

// Saves that pick their own name run one at a time.
let saveQueue = null;
async function queueSave(run) {
  const { createSaveQueue } = await import("../shared/exportIdentity.js");
  saveQueue ||= createSaveQueue();
  return saveQueue(run);
}

async function saveSongToCloneHeroLibrary(userDataPath, songId, cloneHeroLibraryFolder, { format = "folder", ...options } = {}) {
  const libraryFolder = folderPathValue(cloneHeroLibraryFolder);
  if (!libraryFolder) throw new Error("Choose a Clone Hero / YARG library folder in Settings first.");
  return queueSave(async () => {
    const song = await getSong(userDataPath, songId);
    const sng = format === "sng";
    const target = await exportTarget(libraryFolder, song, { format, copy: true });
    const out = sng
      ? await exportSongToSng(userDataPath, songId, target.path, options)
      : await exportSongToFolder(userDataPath, songId, target.path, { ...options, ownOnly: true });
    // The same project saved here before the other way: the games list both.
    const other = await exportTarget(libraryFolder, song, { format: sng ? "folder" : "sng", copy: true });
    return { ...out, ...(other.own ? { otherCopy: other.path } : {}) };
  });
}

// Export all and Export here: a song folder (or a .sng) inside the picked
// folder. `taken` holds the names already used in this run.
async function exportSongIntoFolder(userDataPath, songId, folder, taken, { format = "folder", legacyName = "", ...options } = {}) {
  return queueSave(async () => {
    const song = await getSong(userDataPath, songId);
    const target = await exportTarget(folder, song, { format, taken, legacyName });
    taken.add(target.name.toLowerCase());
    return format === "sng"
      ? exportSongToSng(userDataPath, songId, target.path, options)
      : exportSongToFolder(userDataPath, songId, target.path, { ...options, ownOnly: true });
  });
}

module.exports = {
  waitForProjectWrites,
  withProjectWrite: serializeProjectWrite,
  updateSong,
  patchSong,
  SOURCE_ASSET,
  getLibraryRoot,
  saveSong,
  copyProjectContents,
  listSongs,
  listSongSummaries,
  forgetSummary,
  getSong,
  getProjectDeletionDetails,
  assetUrl,
  readAssetBuffer,
  getAssetSource,
  getMediaAssetSource,
  exportSongToFolder,
  exportSongToSng,
  sngFileName,
  saveSongToCloneHeroLibrary,
  exportSongIntoFolder,
  _exportInternals: {
    snapshotProjectForExport,
    chartForExport,
    exportTables,
    canonicalCacheFile,
    canonicalProjectFile,
    preparedAlbumArt,
    syncFile,
    getUserDataPath,
  },
  __test: { atomicCopySelected, assertSelectedSource },
};
