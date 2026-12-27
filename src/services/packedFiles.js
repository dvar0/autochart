// Files opened from a .sng on the desktop. The page holds what it reads out of
// one in memory, but large media goes to disk through the main process, which
// takes the file out of the .sng itself.

import { electronFiles, electronLibrary } from "./runtimeBridge.js";

const packedFrom = new WeakMap();

/** Whether the main process can read this .sng from disk. */
export async function songPackageOnDisk(archive) {
  if (!electronLibrary()?.extractSongPackageFile) return false;
  return Boolean((await electronFiles()?.registerSongPackage?.(archive).catch(() => null))?.token);
}

/** Notes that `file` is the entry `name` of `archive`. */
export function markPackedFile(file, archive, name) {
  packedFrom.set(file, { archive, name });
  return file;
}

/** A file capability for a marked file, taken out of its .sng, or null. */
export async function packedFileCapability(file, role) {
  const source = file && packedFrom.get(file);
  if (!source) return null;
  const capability = await electronFiles().registerSongPackage(source.archive);
  if (!capability?.token) return null;
  return electronLibrary().extractSongPackageFile({ token: capability.token, name: source.name, role });
}
