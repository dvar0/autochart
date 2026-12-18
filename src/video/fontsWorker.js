// Add the font bytes sent to the export worker as FontFaces on the worker's
// font set, so the canvas text matches the app's Inter and Baloo 2.
export async function registerWorkerFonts(fontBuffers = []) {
  if (typeof document !== "undefined" || typeof FontFace === "undefined" || !self.fonts) return;
  await Promise.all(
    fontBuffers.map(async (font) => {
      if (!font?.buffer) return;
      try {
        const face = new FontFace(font.family, font.buffer, { weight: String(font.weight || "400"), style: "normal" });
        await face.load();
        self.fonts.add(face);
      } catch {
        // The canvas font stack falls back to system-ui.
      }
    })
  );
}
