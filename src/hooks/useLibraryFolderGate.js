import { useCallback, useRef, useState } from "react";
import { chooseLibraryFolder, getAppSettings } from "../services/appSettings.js";
import { libraryFormat } from "../data/exportFormats.js";
import { isWebApp } from "../services/runtimeBridge.js";
import { t } from "../i18n/index.js";

// Matches the main process refusal when the save's songs folder isn't set
// (the error's `format` names which library, when known).
export function isMissingLibraryFolderError(err) {
  return /library folder in Settings/i.test(err?.message || "");
}

// Shared by every Save to Clone Hero / YARG or Rock Band 3 entry point. When
// that library's songs folder is missing, the save is parked and
// LibraryFolderPrompt asks for the folder; choosing one resumes the save.
export default function useLibraryFolderGate() {
  const [state, setState] = useState({ open: false, error: "", format: null });
  // Bumped after a resumed save; the prompt refocuses Save once React has
  // committed (the button is disabled until then).
  const [refocusToken, setRefocusToken] = useState(0);
  const pendingSaveRef = useRef(null);
  const triggerRef = useRef(null);

  // `formatId` is the library format the save runs (empty: the default).
  const request = useCallback(async (save, formatId = null) => {
    pendingSaveRef.current = save;
    const settings = formatId ? null : await getAppSettings().catch(() => null);
    const format = libraryFormat(formatId || settings?.librarySaveFormat, isWebApp() ? "web" : "desktop");
    setState({ open: true, error: "", format });
  }, []);

  // Run `save` now, or park it behind the prompt if no folder is set yet.
  const run = useCallback(async (save, trigger, formatId = null) => {
    triggerRef.current = trigger || document.activeElement;
    const settings = await getAppSettings().catch(() => null);
    const format = libraryFormat(formatId || settings?.librarySaveFormat, isWebApp() ? "web" : "desktop");
    if (settings && format?.folderKey && !settings[format.folderKey]) {
      pendingSaveRef.current = save;
      setState({ open: true, error: "", format });
      return;
    }
    await save();
  }, []);

  // Put focus back on the Save button unless the user has moved it elsewhere.
  const restoreFocus = useCallback(() => {
    const trigger = triggerRef.current;
    const active = document.activeElement;
    if (trigger?.isConnected && (!active || active === document.body)) trigger.focus();
  }, []);

  const dismiss = useCallback(() => {
    pendingSaveRef.current = null;
    setState((current) => ({ open: false, error: "", format: current.format }));
  }, []);

  const chooseFolderAndSave = useCallback(async () => {
    const format = state.format;
    const key = format?.folderKey || "cloneHeroLibraryFolder";
    let result;
    try {
      result = await chooseLibraryFolder(format);
    } catch (err) {
      const message = String(err?.message || "");
      setState({ open: true, error: message || t("Could not set the songs folder."), format });
      return;
    }
    if (result?.canceled || !result?.settings?.[key]) return;
    const save = pendingSaveRef.current;
    pendingSaveRef.current = null;
    setState({ open: false, error: "", format });
    await save?.();
    setRefocusToken((token) => token + 1);
  }, [state.format]);

  return { ...state, refocusToken, run, request, dismiss, chooseFolderAndSave, restoreFocus };
}
