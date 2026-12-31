// Writing a song into the game's songs folder through a directory handle. The
// project's own earlier save is updated; another project's folder is left alone.

import { createSaveQueue, isProjectExport, numberedName, pickExportName } from "../../shared/exportIdentity.js";
import { isProjectFileName, PROJECT_FILE } from "../../shared/projectFile.js";

// The files an export writes under one of their names (as the desktop export's
// CLONE_HERO_ASSET_NAMES). Saving again replaces them all, so a file from an
// earlier save (song.ogg next to a new song.wav, or a part stem from a "Mute a
// part on a miss" save) can't linger.
const MANAGED_FILE = /^(?:notes\.(?:chart|mid|midi)|song\.(?:ini|ogg|mp3|opus|wav|flac|m4a|aac|aiff?|mp4)|(?:guitar|bass|drums|vocals|keys|rhythm)(?:_\d+)?\.(?:ogg|wav)|album\.(?:png|jpe?g)|background\.(?:png|jpe?g|webp|mp4)|video\.(?:mp4|webm|ogv))$/i;
// cloneHeroFolderName's length cap.
const NAME_MAX_CHARS = 120;
// Written first, so a save cut short is still known as this project's.
const FIRST = ["song.ini", PROJECT_FILE];

const queueSave = createSaveQueue();

async function entriesOf(dir) {
  const entries = [];
  for await (const entry of dir.entries()) entries.push(entry);
  return entries;
}

async function readText(entries, wanted) {
  const found = entries.find(([name, handle]) => handle.kind === "file" && name.toLowerCase() === wanted);
  return found ? (await found[1].getFile()).text() : null;
}

async function isOwnFolder(handle, record) {
  if (handle?.kind !== "directory") return false;
  try {
    const entries = await entriesOf(handle);
    return isProjectExport(record, { ini: await readText(entries, "song.ini") ?? "", projectJson: await readText(entries, PROJECT_FILE) });
  } catch {
    return false;
  }
}

/**
 * Writes `files` ({ name, data }) into this project's folder in `root`, named
 * `base` or `base (n)`. Returns the folder's name.
 */
export function writeSongFolder(root, record, base, files) {
  return queueSave(async () => {
    const present = new Map(await entriesOf(root));
    const { name } = await pickExportName({
      entries: [...present.keys()],
      nameFors: [(n) => numberedName(base, n, NAME_MAX_CHARS)],
      isOwn: (entry) => isOwnFolder(present.get(entry), record),
      isFree: async (entry) => present.get(entry).kind === "directory" && !(await entriesOf(present.get(entry))).length,
    });
    const dir = await root.getDirectoryHandle(name, { create: true });
    const writing = new Set(files.map((file) => file.name.toLowerCase()));
    for (const [stale, handle] of await entriesOf(dir)) {
      if (handle.kind !== "file" || writing.has(stale.toLowerCase())) continue;
      if (MANAGED_FILE.test(stale) || isProjectFileName(stale)) await dir.removeEntry(stale).catch(() => {});
    }
    const rank = (file) => (FIRST.includes(file.name) ? 0 : 1);
    for (const file of [...files].sort((a, b) => rank(a) - rank(b))) {
      const handle = await dir.getFileHandle(file.name, { create: true });
      const writable = await handle.createWritable();
      await writable.write(file.data);
      await writable.close();
    }
    return name;
  });
}
