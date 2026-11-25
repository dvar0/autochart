// Kanji readings for Japanese lyrics. The dictionary is large, so it loads
// the first time a Japanese line needs it, and stays loaded after that.
// Kana with no kanji is spelled without it (shared/jaLyrics.js).

const path = require("path");

let loading = null;

function tokenizer() {
  if (!loading) {
    const kuromoji = require("kuromoji");
    const dicPath = path.join(path.dirname(require.resolve("kuromoji/package.json")), "dict");
    loading = new Promise((resolve, reject) => {
      kuromoji.builder({ dicPath }).build((err, built) => (err ? reject(err) : resolve(built)));
    });
  }
  return loading;
}

async function lyricsToRomaji(text) {
  const { convertLyricText, isJapaneseText } = await import("../shared/jaLyrics.js");
  const source = String(text ?? "");
  // Kana can be spelled without the dictionary, but the dictionary is what
  // splits words and particles, so any Japanese line uses it here.
  if (!isJapaneseText(source)) return convertLyricText(source);
  const built = await tokenizer();
  return convertLyricText(source, (line) => built.tokenize(line));
}

module.exports = { lyricsToRomaji };
