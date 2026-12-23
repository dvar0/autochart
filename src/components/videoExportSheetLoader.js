// The video sheet brings the whole video encoder with it, 1.4 MB of script, so
// it's fetched when the export menu opens instead of when the app starts.
let sheet = null;
let loading = null;

export function loadedVideoExportSheet() {
  return sheet;
}

export function loadVideoExportSheet() {
  loading ||= import("./VideoExportSheet.jsx").then(
    (module) => {
      sheet = module.default;
      return sheet;
    },
    (err) => {
      // Chromium keeps a failed import until the page reloads; others retry.
      loading = null;
      throw err;
    }
  );
  return loading;
}
