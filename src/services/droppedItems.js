// Reads what was dropped or picked into song folders or media files.
// A song folder is any folder holding notes.chart, notes.mid or song.ini; a
// folder without one is searched for song folders inside it, so a whole
// Clone Hero songs directory comes in as all of its songs. A .sng or .zip
// opens as the song folders packed in it. Each song folder is a plain list of
// its own files, the shape importSongFolder() reads.

import { isSongMedia } from "./mediaMetadata.js";
import { SongArchiveError, isSongArchive, songFoldersFromArchive } from "./songArchives.js";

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

// The song folders packed in each archive. One that can't be opened is
// skipped, its reason added to `skipped`; when nothing else came in, the
// first reason is the error.
async function archiveFolders(archives, folders, skipped) {
  for (const archive of archives) {
    try {
      folders.push(...await songFoldersFromArchive(archive));
    } catch (error) {
      if (!(error instanceof SongArchiveError)) throw error;
      skipped.push(error);
    }
  }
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
  // A folder of .sng or .zip songs, as a folder pick reads it.
  archives.push(...files.filter(isSongArchive));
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
    const inFolders = [];
    const skipped = [];
    const directories = entries.filter((entry) => entry?.isDirectory);
    for (const entry of directories) await collectSongFolders(entry, 0, folders, inFolders);
    const fileEntries = entries.filter((entry) => entry?.isFile);
    const picked = fileEntries.length ? await Promise.all(fileEntries.map(entryFile)) : directories.length ? [] : looseFiles;
    await archiveFolders([...picked.filter(isSongArchive), ...inFolders], folders, skipped);
    const files = picked.filter((file) => !isSongArchive(file));
    // A song's files dropped without their folder still make one song.
    const looseSong = isSongFolder(files);
    if (looseSong) folders.push({ name: "", files });
    const media = looseSong ? [] : files.filter(isSongMedia).map((file) => ({ name: file.name, file }));
    if (!media.length && !files.length) throwIfNothing(folders, skipped);
    return {
      folders,
      songs: [...folders, ...media],
      directories: directories.length,
      archives: picked.length - files.length + inFolders.length,
      file: folders.length ? null : files[0] || null,
      skipped: skipped.map((error) => error.message),
    };
  })();
}

/**
 * The song folders in picked files: any .sng or .zip among them, and the rest
 * as one song (a song folder's files picked together), for the importer to
 * explain if it isn't one.
 */
export async function songFoldersFromPickedFiles(fileList) {
  const picked = Array.from(fileList || []);
  const folders = [];
  for (const archive of picked.filter(isSongArchive)) folders.push(...await songFoldersFromArchive(archive));
  const files = picked.filter((file) => !isSongArchive(file));
  if (files.length) folders.push({ name: "", files });
  return folders;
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
  const archives = files.filter(isSongArchive);
  const folders = songFoldersFromFileList(files.filter((file) => !isSongArchive(file)));
  const songFolders = folders.filter(({ files: folderFiles }) => isSongFolder(folderFiles));
  const skipped = [];
  await archiveFolders(archives, songFolders, skipped);
  if (!folders.length) throwIfNothing(songFolders, skipped);
  if (skipped.length) onSkipped?.(skipped.map((error) => error.message));
  return songFolders.length ? songFolders : folders;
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
