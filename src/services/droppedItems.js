// Reads what was dropped or picked into song folders or media files.
// A song folder is any folder holding notes.chart, notes.mid or song.ini; a
// folder without one is searched for song folders inside it, so a whole
// Clone Hero songs directory comes in as all of its songs. A .sng or .zip
// opens as the song folders packed in it. Each song folder is a plain list of
// its own files, the shape importSongFolder() reads.

import { isSongMedia } from "./mediaMetadata.js";
import { SongArchiveError, isSongArchive, songFoldersFromArchive } from "./songArchives.js";
import { inspectRbFile, rbSongSource, sniffRbContainer } from "./rbImport.js";

const SONG_FILES = new Set(["notes.chart", "notes.mid", "notes.midi", "song.ini"]);
const MAX_DEPTH = 8;

function isSongFolder(files) {
  return files.some((file) => SONG_FILES.has(file.name.toLowerCase()));
}

/** Whether a drag carries files or folders at all. */
export function dragHasFiles(event) {
  return Array.from(event.dataTransfer?.items || []).some((item) => item.kind === "file");
}

/**
 * Best guess, mid-drag, at whether folders are coming: a folder has no MIME
 * type, while songs and videos usually do. The drop itself checks for real.
 */
export function dragLooksLikeFolders(event) {
  const items = Array.from(event.dataTransfer?.items || []).filter((item) => item.kind === "file");
  return items.length > 0 && items.every((item) => !item.type);
}

/** Best guess, mid-drag, at whether several songs are coming: folders, or more than one file. */
export function dragLooksLikeSongs(event) {
  const items = Array.from(event.dataTransfer?.items || []).filter((item) => item.kind === "file");
  return items.length > 1 || dragLooksLikeFolders(event);
}

function readEntries(reader) {
  return new Promise((resolve, reject) => reader.readEntries(resolve, reject));
}

async function listDirectory(entry) {
  const reader = entry.createReader();
  const entries = [];
  // readEntries returns the listing in batches until it comes back empty.
  for (let batch = await readEntries(reader); batch.length; batch = await readEntries(reader)) {
    entries.push(...batch);
  }
  return entries;
}

function entryFile(entry) {
  return new Promise((resolve, reject) => entry.file(resolve, reject));
}

// The song folders packed in each archive, and each Rock Band container's
// songs (one becomes a lazy folder entry, several become a pack).
async function archiveFolders(archives, folders, skipped, packs = []) {
  for (const archive of archives) {
    try {
      if (isSongArchive(archive)) {
        folders.push(...await songFoldersFromArchive(archive));
        continue;
      }
      if (await sniffRbContainer(archive)) {
        await collectContainer(archive, folders, [], packs, skipped);
      }
    } catch (error) {
      if (!(error instanceof SongArchiveError)) throw error;
      skipped.push(error);
    }
  }
}

async function collectContainer(file, folders, songs, packs, skipped) {
  let inspection;
  try {
    inspection = await inspectRbFile(file);
  } catch (error) {
    skipped.push(error);
    return;
  }
  if (inspection.songs.length > 1) {
    packs.push({
      file,
      kind: inspection.kind,
      title: inspection.title,
      songs: inspection.songs.map((song) => ({
        ...song,
        rbSource: rbSongSource(file, inspection, song),
      })),
    });
    return;
  }
  const song = inspection.songs[0];
  if (!song) {
    skipped.push(new Error(`No songs found in ${file.name || "this file"}.`));
    return;
  }
  const rbSource = rbSongSource(file, inspection, song);
  const entry = { name: song.title || file.name, rbSource };
  folders.push(entry);
  songs.push(entry);
}

function withPacks(folders, packs) {
  Object.defineProperty(folders, "packs", { value: packs, enumerable: false, configurable: true });
  return folders;
}

function throwIfNothing(folders, skipped) {
  if (!folders.length && skipped.length) throw skipped[0];
}

async function collectSongFolders(entry, depth, folders, archives) {
  const entries = await listDirectory(entry);
  const files = await Promise.all(entries.filter((child) => child.isFile).map(entryFile));
  if (isSongFolder(files)) {
    folders.push({ name: entry.name, files });
    return;
  }
  // A folder of .sng or .zip or Rock Band songs, as a folder pick reads it.
  for (const file of files) {
    if (isSongArchive(file) || await sniffRbContainer(file)) archives.push(file);
  }
  if (depth >= MAX_DEPTH) return;
  const children = entries.filter((child) => child.isDirectory).sort((a, b) => a.name.localeCompare(b.name));
  for (const child of children) await collectSongFolders(child, depth + 1, folders, archives);
}

/**
 * Reads a drop into { folders, songs, directories, archives, file, skipped }.
 * `folders` lists every song folder found; `songs` is those folders plus
 * each loose audio or video file as { name, file }; `file` is the first loose
 * file when no song folder was dropped; `skipped` says why each archive that
 * couldn't be opened was left out.
 * The DataTransfer is only readable during the drop event, so call this
 * from the handler before awaiting anything else.
 */
export function readDrop(dataTransfer) {
  const items = Array.from(dataTransfer?.items || []).filter((item) => item.kind === "file");
  const entries = items.map((item) => item.webkitGetAsEntry?.() || null);
  const looseFiles = Array.from(dataTransfer?.files || []);
  return (async () => {
    const folders = [];
    const songs = [];
    const inFolders = [];
    const skipped = [];
    const packs = [];
    const directories = entries.filter((entry) => entry?.isDirectory);
    for (const entry of directories) await collectSongFolders(entry, 0, folders, inFolders);
    const fileEntries = entries.filter((entry) => entry?.isFile);
    const picked = fileEntries.length ? await Promise.all(fileEntries.map(entryFile)) : directories.length ? [] : looseFiles;
    const remaining = [];
    for (const file of picked) {
      if (isSongArchive(file)) {
        await archiveFolders([file], folders, skipped, packs);
      } else if (await sniffRbContainer(file)) {
        await collectContainer(file, folders, songs, packs, skipped);
      } else {
        remaining.push(file);
      }
    }
    await archiveFolders(inFolders, folders, skipped, packs);
    for (const folder of folders) {
      if (!songs.includes(folder)) songs.push(folder);
    }
    const files = remaining;
    // A song's files dropped without their folder still make one song.
    const looseSong = isSongFolder(files);
    if (looseSong) {
      const entry = { name: "", files };
      folders.push(entry);
      songs.push(entry);
    }
    const media = looseSong ? [] : files.filter(isSongMedia).map((file) => ({ name: file.name, file }));
    songs.push(...media);
    if (!media.length && !files.length && !packs.length) throwIfNothing(folders, skipped);
    return {
      folders,
      songs,
      directories: directories.length,
      archives: picked.length - files.length + inFolders.length,
      file: folders.length || packs.length ? null : files[0] || null,
      skipped: skipped.map((error) => error.message),
      packs,
    };
  })();
}

/**
 * The song folders in picked files: any .sng or .zip among them, and the rest
 * as one song (a song folder's files picked together), for the importer to
 * explain if it isn't one. Multi-song Rock Band packs are on the returned
 * array's non-enumerable `packs` property.
 */
export async function songFoldersFromPickedFiles(fileList) {
  const picked = Array.from(fileList || []);
  const folders = [];
  const packs = [];
  const skipped = [];
  const remaining = [];
  for (const file of picked) {
    if (isSongArchive(file)) folders.push(...await songFoldersFromArchive(file));
    else if (await sniffRbContainer(file)) await collectContainer(file, folders, [], packs, skipped);
    else remaining.push(file);
  }
  if (remaining.length) folders.push({ name: "", files: remaining });
  if (!folders.length && skipped.length) throw skipped[0];
  return withPacks(folders, packs);
}

// Phones and tablets can't pick a folder: their browsers ignore
// webkitdirectory, so a song's files (or its .sng/.zip) are picked instead.
const UA = globalThis.navigator?.userAgent || "";
const TOUCH_MAC = /Macintosh/.test(UA) && (globalThis.navigator?.maxTouchPoints || 0) > 1;
export const CAN_PICK_FOLDERS = typeof HTMLInputElement !== "undefined"
  && "webkitdirectory" in HTMLInputElement.prototype
  && !/Android|iPhone|iPad|iPod/i.test(UA) && !TOUCH_MAC;

/**
 * The song folders in a folder pick: every song folder by its relative
 * path (see songFoldersFromFileList), plus the songs packed in any .sng or
 * .zip inside it. An archive that can't be opened is left out, and
 * `onSkipped` gets the reasons.
 */
export async function songFoldersFromFolderPick(fileList, { onSkipped } = {}) {
  const files = Array.from(fileList || []);
  const packs = [];
  const skipped = [];
  const archives = [];
  const remaining = [];
  for (const file of files) {
    if (isSongArchive(file)) archives.push(file);
    else if (await sniffRbContainer(file)) archives.push(file);
    else remaining.push(file);
  }
  const folders = songFoldersFromFileList(remaining);
  const songFolders = folders.filter(({ files: folderFiles }) => isSongFolder(folderFiles));
  await archiveFolders(archives, songFolders, skipped, packs);
  if (!folders.length && !songFolders.length) throwIfNothing(songFolders, skipped);
  if (skipped.length) onSkipped?.(skipped.map((error) => error.message));
  return withPacks(songFolders.length ? songFolders : folders, packs);
}

/**
 * Splits a folder picker's FileList into song folders by their relative
 * paths, so picking a songs directory brings in every song inside it. A pick
 * with no song folder in it comes back whole, for the importer to explain.
 */
export function songFoldersFromFileList(fileList) {
  const files = Array.from(fileList || []);
  const byFolder = new Map();
  for (const file of files) {
    const path = file.webkitRelativePath || file.name;
    const folder = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    if (!byFolder.has(folder)) byFolder.set(folder, []);
    byFolder.get(folder).push(file);
  }
  const folders = [...byFolder.entries()]
    .filter(([, folderFiles]) => isSongFolder(folderFiles))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([path, folderFiles]) => ({ name: path.split("/").pop(), files: folderFiles }));
  return folders.length || !files.length ? folders : [{ name: files[0].webkitRelativePath?.split("/")[0] || "", files }];
}
