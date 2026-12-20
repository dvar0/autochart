import { t } from "../i18n/index.js";

// The code the main process puts on a write error it decided was Windows
// Controlled folder access (electron/folderAccess.cjs annotateWriteError).
export const FOLDER_ACCESS_BLOCKED = "FOLDER_ACCESS_BLOCKED";

// Errors from the main process reach the page with only their message, so
// the code also leads the message.
export function isFolderAccessBlocked(error) {
  if (!error) return false;
  return error.code === FOLDER_ACCESS_BLOCKED || String(error.message || "").startsWith(FOLDER_ACCESS_BLOCKED);
}

// The one place a blocked write becomes text. Anything else keeps its own
// message untouched.
export function folderAccessBlockedMessage() {
  return t("Windows Security blocked Autochart from saving here. Allow Autochart in Controlled folder access, or pick a folder outside Documents.");
}

export function folderAccessErrorMessage(error, fallback = "") {
  if (isFolderAccessBlocked(error)) return folderAccessBlockedMessage();
  return String(error?.message || fallback || "");
}

// Returns the error to show for a failed save/export: a Controlled folder
// access block gets the plain explanation (same code kept), anything else
// passes through unchanged.
export function remapFolderAccessError(error) {
  if (!isFolderAccessBlocked(error)) return error;
  const mapped = new Error(folderAccessBlockedMessage());
  mapped.code = error.code;
  return mapped;
}
