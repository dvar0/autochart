// Japanese lyrics → the romaji the vocals model reads.
//
// Kana is spelled here. Kanji needs the dictionary, which the desktop app
// loads (electron/jaRomaji.cjs). The browser build has no dictionary.

import { getAutochartBridge } from "./runtimeBridge.js";
import { convertLyricText, isJapaneseText } from "../../shared/jaLyrics.js";

function hasKanji(text) {
  return /[\u3400-\u9fff]/.test(String(text ?? ""));
}

export async function toRomajiLyrics(text) {
  const source = String(text ?? "");
  if (!isJapaneseText(source)) return convertLyricText(source);
  const bridge = getAutochartBridge()?.lyrics;
  if (bridge?.toRomaji) return bridge.toRomaji(source);
  // Kana still spells without the dictionary. Kanji does not.
  if (!hasKanji(source)) return convertLyricText(source);
  const error = new Error("Japanese readings need the desktop app.");
  error.code = "desktop";
  throw error;
}
