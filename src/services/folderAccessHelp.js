import { t } from "../i18n/index.js";
import {
  folderAccessBlockedMessage,
  isFolderAccessBlocked,
  remapFolderAccessError,
} from "../lib/folderAccessErrors.js";
import { getAutochartBridge } from "./runtimeBridge.js";

// The button that goes with the blocked-write message: opens Windows
// Security's ransomware protection page, where Controlled folder access can
// allow Autochart. No-op outside the desktop app.
export async function openFolderAccessSettings() {
  const bridge = getAutochartBridge()?.folderAccess;
  if (!bridge?.openProtectionSettings) return;
  await bridge.openProtectionSettings().catch(() => {});
}

// Shows the blocked-write explanation with its button. Fire-and-forget from
// the save/export error paths; overlapping asks collapse into one dialog.
// The dialog is imported lazily so this service stays loadable outside the
// renderer (plain Node harnesses import the save/export services).
export function offerFolderAccessHelp() {
  void import("../components/ConfirmDialog.jsx")
    .then(({ askConfirm }) => askConfirm({
      title: t("Windows Security blocked the save"),
      body: folderAccessBlockedMessage(),
      confirmLabel: t("Open Windows Security"),
    }))
    .then((open) => (open ? openFolderAccessSettings() : undefined))
    .catch(() => {});
}

// Routes a failed save/export through the folder-access mapping: a Controlled
// folder access block shows the help dialog and comes back with the plain
// message; any other error passes through untouched.
export function routeFolderAccessError(error) {
  if (!isFolderAccessBlocked(error)) return error;
  offerFolderAccessHelp();
  return remapFolderAccessError(error);
}
