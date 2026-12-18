import { useCallback, useEffect, useState } from "react";
import { getAppSettings, subscribeAppSettings, updateAppSettings } from "../services/appSettings.js";
import { defaultFormatId, normalizeFormatId } from "../data/exportFormats.js";

const SETTING_KEYS = { export: "exportFormat", library: "librarySaveFormat" };

// The chosen default for an export kind, kept in step with Settings and every
// other menu through the shared settings events.
export default function useExportFormatDefault(kind, platform) {
  const key = SETTING_KEYS[kind] || "exportFormat";
  const fallback = defaultFormatId(kind, platform);
  const read = (settings) => normalizeFormatId(settings?.[key], kind, platform);
  const [value, setValue] = useState(fallback);

  useEffect(() => {
    let alive = true;
    getAppSettings()
      .then((settings) => {
        if (alive) setValue(read(settings));
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [key, kind, platform]);

  useEffect(() => subscribeAppSettings((settings) => setValue(read(settings))), [key, kind, platform]);

  const setDefault = useCallback(async (id) => {
    const nextId = normalizeFormatId(id, kind, platform);
    setValue(nextId);
    try {
      const settings = await updateAppSettings({ [key]: nextId });
      if (settings) setValue(read(settings));
    } catch {
      // Keep the current default when saving fails.
      getAppSettings().then((settings) => setValue(read(settings))).catch(() => {});
    }
  }, [key, kind, platform]);

  return [value, setDefault];
}
