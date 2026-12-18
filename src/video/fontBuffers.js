// The app's fonts as bytes, for the export worker (a worker has no page CSS
// fonts). Fetched once per session and cached.
// Inlined as data URLs so the export worker also gets the font bytes in the
// packaged app (file:// pages can't fetch relative asset URLs).
import inter400 from "@fontsource/inter/files/inter-latin-400-normal.woff2?inline";
import inter500 from "@fontsource/inter/files/inter-latin-500-normal.woff2?inline";
import inter600 from "@fontsource/inter/files/inter-latin-600-normal.woff2?inline";
import inter700 from "@fontsource/inter/files/inter-latin-700-normal.woff2?inline";
import baloo800 from "@fontsource/baloo-2/files/baloo-2-latin-800-normal.woff2?inline";

export const VIDEO_FONT_DESCRIPTORS = [
  { key: "inter400", family: "Inter", weight: "400", url: inter400 },
  { key: "inter500", family: "Inter", weight: "500", url: inter500 },
  { key: "inter600", family: "Inter", weight: "600", url: inter600 },
  { key: "inter700", family: "Inter", weight: "700", url: inter700 },
  { key: "baloo800", family: "Baloo 2", weight: "800", url: baloo800 },
];

let fontCache = null;

function dataUrlToArrayBuffer(url) {
  const comma = url.indexOf(",");
  if (comma < 0) throw new Error("Invalid data URL.");
  const binary = atob(url.slice(comma + 1));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

async function loadFontBuffer(url) {
  if (typeof url === "string" && url.startsWith("data:")) return dataUrlToArrayBuffer(url);
  const response = await fetch(url);
  if (!response.ok) throw new Error("Font request failed.");
  return response.arrayBuffer();
}

export function loadVideoFontBuffers() {
  if (!fontCache) {
    fontCache = Promise.all(
      VIDEO_FONT_DESCRIPTORS.map(async (font) => {
        try {
          return { key: font.key, family: font.family, weight: font.weight, buffer: await loadFontBuffer(font.url) };
        } catch {
          return { key: font.key, family: font.family, weight: font.weight, buffer: null };
        }
      })
    );
  }
  return fontCache;
}

// Make sure the fonts the compositor asks canvas for are ready in the page
// before the preview draws (document CSS already provides them).
export async function loadMainThreadFonts() {
  if (typeof document === "undefined" || !document.fonts?.load) return;
  try {
    await Promise.all([
      document.fonts.load('600 24px "Inter"'),
      document.fonts.load('700 24px "Inter"'),
      document.fonts.load('400 24px "Inter"'),
      document.fonts.load('800 24px "Baloo 2"'),
    ]);
  } catch {
    // Fall back to the system faces the font stacks name.
  }
}
