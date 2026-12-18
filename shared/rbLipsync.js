// Rock Band 3 CharLipSync lip-sync engine. Pure JavaScript, no Node APIs.
// Turns the exported vocal chart's timed notes and lyrics into 30 fps
// viseme frames (mouth shapes + deterministic blinks) for the Milo writer.
//
// The 36 Rock Band 3 visemes are 15 mouth pairs (Name_hi and Name_lo, always
// carrying the same weight) plus six eye/brow shapes. Only mouth pairs and
// Blink are emitted. Mouth peaks at PEAK_MOUTH_WEIGHT (136/255).

import { toRomaji } from "wanakana";
import { isJapaneseText } from "./jaLyrics.js";

export const LIPSYNC_FPS = 30;
export const PEAK_MOUTH_WEIGHT = 136;
export const MOUTH_VISEMES = Object.freeze([
  "Bump", "Cage", "Church", "Earth", "Eat", "Fave", "If", "New", "Oat", "Ox", "Roar", "Size", "Though", "Told", "Wet",
]);
export const ALL_RB3_VISEMES = Object.freeze([
  ...MOUTH_VISEMES.flatMap((name) => [`${name}_hi`, `${name}_lo`]),
  "Blink", "Squint", "Brow_up", "Brow_down", "Brow_aggressive", "Brow_pouty",
].sort());
const VOWEL_VISEMES = new Set(["Eat", "If", "Ox", "Oat", "Wet", "Earth"]);

const ENGLISH_IRREGULAR = {
  the: "Though Earth", you: "Eat Wet", your: "Eat Oat Roar", one: "Wet Earth New", once: "Wet Earth New Size",
  two: "Told Wet", who: "Wet", what: "Wet Ox Told", where: "Wet Cage Roar", love: "New Earth Fave",
  come: "Cage Earth Bump", some: "Size Earth Bump", done: "Told Earth New", none: "New Earth New",
  have: "Cage Ox Fave", give: "Cage If Fave", live: "New If Fave", move: "Bump Wet Fave",
  know: "New Oat", knew: "New Wet", right: "Roar Eat Told", night: "New Eat Told", light: "New Eat Told",
  through: "Though Roar Wet", though: "Though Oat", thought: "Though Ox Told", enough: "Eat New Earth Fave",
  laugh: "New Cage Fave", heart: "Cage Ox Roar Told", eye: "Ox Eat", eyes: "Ox Eat Size",
  could: "Cage Wet Told", would: "Wet Wet Told", should: "Church Wet Told", world: "Wet Earth New Told",
  word: "Wet Earth Told", work: "Wet Earth Cage", oh: "Oat", ooh: "Wet", yeah: "Eat Cage", ah: "Ox",
  uh: "Earth", hey: "Cage Eat", they: "Though Cage Eat", their: "Though Cage Roar", there: "Though Cage Roar",
  said: "Size Cage Told", says: "Size Cage Size", are: "Ox Roar", were: "Wet Earth Roar", was: "Wet Earth Size",
  of: "Earth Fave", to: "Told Wet", do: "Told Wet", into: "If New Told Wet", from: "Fave Roar Earth Bump",
  people: "Bump Eat Bump New", fire: "Fave Ox Eat Roar", our: "Ox Wet Roar", hour: "Ox Wet Roar",
  again: "Earth Cage Eat New", because: "Bump Eat Cage Wet Size", beautiful: "Bump Eat Wet Told If Fave Wet New",
  heaven: "Cage Earth Fave Earth New", love_: "New Earth Fave",
};

function obj(viseme, vowel) {
  return { viseme, vowel: vowel === undefined ? VOWEL_VISEMES.has(viseme) : Boolean(vowel) };
}

function fromWords(spec) {
  return String(spec || "").split(/\s+/).filter(Boolean).map((name) => obj(name, VOWEL_VISEMES.has(name)));
}

function normalizeLetters(text, lang) {
  let value = String(text ?? "").toLowerCase();
  // Strip rich text tags, lyric marks and punctuation; keep apostrophes for contractions.
  value = value.replace(/<[^>]*>/g, "").replace(/[#^*%$/§=\-+]+/g, " ").replace(/[^\p{L}\p{M}'ñçü ]+/gu, " ");
  if (lang === "en") value = value.replace(/[^a-z']/g, "");
  else if (lang === "es" || lang === "pt") {
    value = value.normalize("NFD");
    // Keep ñ/ã/õ tildes and ç cedilla; strip the other accent marks.
    value = value.replace(lang === "es"
      ? /[\u0300-\u0302\u0304-\u0307\u0309-\u036f]/g
      : /[\u0300-\u0302\u0304-\u0307\u0309-\u0326\u0328-\u036f]/g, "");
    value = value.normalize("NFC");
  }
  return value.replace(/'/g, "");
}

function englishWord(word) {
  const irregular = ENGLISH_IRREGULAR[word];
  if (irregular) return fromWords(irregular);
  const out = [];
  let w = word;
  // Verb/plural endings that change the vowel or add a syllable.
  if (w.length > 3 && w.endsWith("ies")) w = `${w.slice(0, -3)}y`;
  else if (w.length > 2 && w.endsWith("es") && /(?:s|x|z|ch|sh)$/.test(w.slice(0, -2))) w = w.slice(0, -2);
  else if (w.length > 2 && w.endsWith("ed") && !/[td]$/.test(w.slice(0, -2))) w = w.slice(0, -2);
  else if (w.length > 2 && w.endsWith("s") && !/ss$/.test(w) && !w.endsWith("ous")) w = w.slice(0, -1);
  // Suffixes keep the stem's own sounds before the ending.
  if (w.length > 4 && (w.endsWith("tion") || w.endsWith("sion"))) {
    out.push(...englishWord(w.slice(0, -4)), obj("Church"), obj("Earth"), obj("New"));
    return out;
  }
  if (w.length > 4 && w.endsWith("ture")) {
    out.push(...englishWord(w.slice(0, -4)), obj("Church"), obj("Earth"), obj("Roar"));
    return out;
  }
  if (w.length > 3 && w.endsWith("ous")) {
    out.push(...englishWord(w.slice(0, -3)), obj("Earth"), obj("Size"));
    return out;
  }
  let magicE = false;
  if (w.length > 2 && w.endsWith("e") && /[aeiouy]/.test(w.slice(0, -2)) && !/[aeiouy]e$/.test(w)) {
    magicE = true;
    w = w.slice(0, -1);
  }
  const silentPair = (i) => {
    const rest = w.slice(i);
    if (i === 0 && /^(?:kn|gn)/.test(rest)) return "new";
    if (i === 0 && rest.startsWith("wr")) return "roar";
    if (i === 0 && rest.startsWith("ps")) return "size";
    return "";
  };
  let i = 0;
  let sawVowel = false;
  while (i < w.length) {
    const rest = w.slice(i);
    const pair = rest.slice(0, 2);
    const tri = rest.slice(0, 3);
    if (tri === "igh") { out.push(obj("Ox"), obj("Eat")); i += 3; sawVowel = true; continue; }
    if (tri === "tch") { out.push(obj("Church")); i += 3; continue; }
    if (pair === "gh" && sawVowel) { i += 2; continue; }
    if (pair === "gh" && i === 0) { out.push(obj("Cage")); i += 2; continue; }
    const silent = silentPair(i);
    if (silent) { out.push(obj(silent === "new" ? "New" : silent === "roar" ? "Roar" : "Size")); i += 2; continue; }
    if (pair === "ch" || pair === "sh") { out.push(obj("Church")); i += 2; continue; }
    if (pair === "th") { out.push(obj("Though")); i += 2; continue; }
    if (pair === "ph") { out.push(obj("Fave")); i += 2; continue; }
    if (pair === "wh") { out.push(obj("Wet")); i += 2; continue; }
    if (pair === "qu") { out.push(obj("Cage"), obj("Wet")); i += 2; continue; }
    if (pair === "ck") { out.push(obj("Cage")); i += 2; continue; }
    if (pair === "ng") { out.push(obj("Cage")); i += 2; continue; }
    if (pair === "ee" || pair === "ea" || pair === "ie") { out.push(obj("Eat")); i += 2; sawVowel = true; continue; }
    if (pair === "oo") { out.push(obj("Wet")); i += 2; sawVowel = true; continue; }
    if (pair === "ou") { out.push(obj("Ox"), obj("Wet")); i += 2; sawVowel = true; continue; }
    if (pair === "ow") { out.push(obj("Oat")); i += 2; sawVowel = true; continue; }
    if (pair === "oi" || pair === "oy") { out.push(obj("Oat"), obj("Eat")); i += 2; sawVowel = true; continue; }
    if (pair === "ai" || pair === "ay" || pair === "ei" || pair === "ey") { out.push(obj("Cage"), obj("Eat")); i += 2; sawVowel = true; continue; }
    if (pair === "au" || pair === "aw") { out.push(obj("Ox")); i += 2; sawVowel = true; continue; }
    if (pair === "oa") { out.push(obj("Oat")); i += 2; sawVowel = true; continue; }
    if (pair === "er" || pair === "ir" || pair === "ur") { out.push(obj("Earth"), obj("Roar")); i += 2; sawVowel = true; continue; }
    if (pair === "ar") { out.push(obj("Ox"), obj("Roar")); i += 2; sawVowel = true; continue; }
    if (pair === "or") { out.push(obj("Oat"), obj("Roar")); i += 2; sawVowel = true; continue; }
    const c = rest[0];
    if (c === "c") {
      const soft = /[eiy]/.test(rest[1] || "");
      out.push(obj(soft ? "Size" : "Cage")); i += 1; continue;
    }
    if (c === "g") {
      const soft = /[eiy]/.test(rest[1] || "");
      out.push(obj(soft ? "Church" : "Cage")); i += 1; continue;
    }
    if (c === "x") { out.push(obj("Cage"), obj("Size")); i += 1; continue; }
    if (c === "a") {
      if (magicE) out.push(obj("Cage", true));
      else if (/[rl]/.test(w[i + 1] || "")) out.push(obj("Ox", true));
      else out.push(obj("Cage", true));
      i += 1; sawVowel = true; continue;
    }
    if (c === "e") {
      if (magicE && i === w.length - 1) { i += 1; continue; }
      out.push(obj(magicE && i === w.length - 1 ? "Eat" : "Cage", true)); i += 1; sawVowel = true; continue;
    }
    if (c === "i") {
      if (magicE) { out.push(obj("Ox"), obj("Eat")); i += 1; }
      else { out.push(obj("If")); i += 1; }
      sawVowel = true; continue;
    }
    if (c === "o") {
      out.push(obj(magicE || i === w.length - 1 ? "Oat" : "Ox")); i += 1; sawVowel = true; continue;
    }
    if (c === "u") {
      out.push(obj(magicE || i === w.length - 1 ? "Wet" : "Earth")); i += 1; sawVowel = true; continue;
    }
    if (c === "y") {
      if (i === 0 || i === w.length - 1) out.push(obj("Eat")); else out.push(obj("If"));
      i += 1; sawVowel = true; continue;
    }
    if (c === "j") { out.push(obj("Church")); i += 1; continue; }
    if (c === "w") { out.push(obj("Wet", false)); i += 1; continue; }
    if (c === "p" || c === "b" || c === "m") { out.push(obj("Bump", false)); i += 1; continue; }
    if (c === "f" || c === "v") { out.push(obj("Fave", false)); i += 1; continue; }
    if (c === "t" || c === "d") { out.push(obj("Told", false)); i += 1; continue; }
    if (c === "s" || c === "z") { out.push(obj("Size", false)); i += 1; continue; }
    if (c === "n" || c === "l") { out.push(obj("New", false)); i += 1; continue; }
    if (c === "r") { out.push(obj("Roar", false)); i += 1; continue; }
    if (c === "k" || c === "q" || c === "h") { out.push(obj("Cage", false)); i += 1; continue; }
    i += 1;
  }
  return out.length ? out : [obj("Ox", true)];
}

function spanishWord(word) {
  const out = [];
  let i = 0;
  while (i < word.length) {
    const rest = word.slice(i);
    const pair = rest.slice(0, 2);
    const c = rest[0];
    if (pair === "ch") { out.push(obj("Church")); i += 2; continue; }
    if (pair === "ll") { out.push(obj("Eat")); i += 2; continue; }
    if (pair === "rr") { out.push(obj("Roar")); i += 2; continue; }
    if (pair === "qu") { out.push(obj("Cage")); i += 2; continue; }
    if (pair === "gu" && /[ei]/.test(rest[2] || "") && rest[2] !== "ü") { out.push(obj("Cage")); i += 2; continue; }
    if (c === "h") { i += 1; continue; }
    if (c === "c" || c === "z") { out.push(obj(/[ei]/.test(rest[1] || "") || c === "z" ? "Size" : "Cage")); i += 1; continue; }
    if (c === "g") { out.push(obj(/[ei]/.test(rest[1] || "") ? "Cage" : "Cage")); i += 1; continue; }
    if (c === "j") { out.push(obj("Cage")); i += 1; continue; }
    if (c === "v" || c === "b" || c === "p" || c === "m") { out.push(obj("Bump")); i += 1; continue; }
    if (c === "f") { out.push(obj("Fave")); i += 1; continue; }
    if (c === "t" || c === "d") { out.push(obj("Told")); i += 1; continue; }
    if (c === "s" || c === "x") { out.push(obj("Size")); i += 1; continue; }
    if (c === "n" || c === "l" || c === "ñ") { out.push(obj("New")); i += 1; continue; }
    if (c === "r") { out.push(obj("Roar")); i += 1; continue; }
    if (c === "a") { out.push(obj("Ox", true)); i += 1; continue; }
    if (c === "e") { out.push(obj("Cage", true)); i += 1; continue; }
    if (c === "i" || c === "y") { out.push(obj("Eat", true)); i += 1; continue; }
    if (c === "o") { out.push(obj("Oat", true)); i += 1; continue; }
    if (c === "u" || c === "ü") { out.push(obj("Wet", true)); i += 1; continue; }
    i += 1;
  }
  return out.length ? out : [obj("Ox", true)];
}

function portugueseWord(word) {
  const out = [];
  let i = 0;
  while (i < word.length) {
    const rest = word.slice(i);
    const pair = rest.slice(0, 2);
    const c = rest[0];
    if (pair === "ch") { out.push(obj("Church")); i += 2; continue; }
    if (pair === "lh" || pair === "nh") { out.push(obj("New")); i += 2; continue; }
    if (pair === "rr") { out.push(obj("Roar")); i += 2; continue; }
    if (pair === "ss") { out.push(obj("Size")); i += 2; continue; }
    if (pair === "qu" || pair === "gu") {
      const next = rest[2] || "";
      if (/[ei]/.test(next)) { out.push(obj(c === "q" ? "Cage" : "Cage")); i += 2; continue; }
    }
    if (c === "c") {
      if (rest[1] === "e" || rest[1] === "i" || rest[1] === "ç") { out.push(obj("Size")); i += rest[1] === "ç" ? 2 : 1; continue; }
      out.push(obj("Cage")); i += 1; continue;
    }
    if (c === "ç") { out.push(obj("Size")); i += 1; continue; }
    if (c === "z") { out.push(obj("Size")); i += 1; continue; }
    if (c === "x") { out.push(obj("Church")); i += 1; continue; }
    if (c === "j") { out.push(obj("Church")); i += 1; continue; }
    if (c === "g") { out.push(obj(/[ei]/.test(rest[1] || "") ? "Church" : "Cage")); i += 1; continue; }
    if (c === "h") { i += 1; continue; }
    if (c === "t" || c === "d") {
      const next = rest[1] || "";
      if (next === "i" || next === "e" && i === word.length - 2 && i >= word.length - 3) { out.push(obj("Church")); i += 1; continue; }
      out.push(obj("Told")); i += 1; continue;
    }
    if (c === "l") {
      if (i === word.length - 1) out.push(obj("Wet", false));
      else out.push(obj("New"));
      i += 1; continue;
    }
    if (c === "s") {
      if (rest.slice(0, 3) === "sci") { out.push(obj("Size")); i += 3; continue; }
      out.push(obj("Size")); i += 1; continue;
    }
    if (c === "v" || c === "f") { out.push(obj("Fave")); i += 1; continue; }
    if (c === "b" || c === "p" || c === "m") { out.push(obj("Bump")); i += 1; continue; }
    if (c === "n") { out.push(obj("New")); i += 1; continue; }
    if (c === "r") { out.push(obj("Roar")); i += 1; continue; }
    if (c === "a" || c === "ã") {
      if (c === "ã" && rest.startsWith("ão")) { out.push(obj("Ox", true), obj("Wet", true)); i += 2; continue; }
      out.push(obj("Ox", true)); i += 1; continue;
    }
    if (c === "e") { out.push(obj("Cage", true)); i += 1; continue; }
    if (c === "i") { out.push(obj("Eat", true)); i += 1; continue; }
    if (c === "o" || c === "õ") { out.push(obj("Oat", true)); i += 1; continue; }
    if (c === "u") { out.push(obj("Wet", true)); i += 1; continue; }
    i += 1;
  }
  return out.length ? out : [obj("Ox", true)];
}

function japaneseRomaji(text) {
  const source = String(text ?? "");
  if (/[\u3400-\u9fff]/.test(source) && !/[\u3040-\u30ff]/.test(source)) {
    return [...source.replace(/[^\u3400-\u9fff]/g, "")].map(() => "o").join("") || "o";
  }
  if (/[\u3040-\u30ff]/.test(source)) {
    let spelled = toRomaji(source).toLowerCase();
    // Kanji left in mixed kana text still gets a mouth shape instead of
    // being dropped by the consonant scan.
    spelled = spelled.replace(/[\u3400-\u9fff]/g, "o");
    // Wanakana renders a prolonged sound mark as '-'; repeat the previous vowel.
    spelled = spelled.replace(/-/g, (match, offset) => {
      const before = spelled.slice(0, offset).match(/[aeiou](?!.*[aeiou])/);
      return before ? before[0] : "o";
    });
    return spelled;
  }
  return source;
}

function japaneseVowel(vowel) {
  return obj(vowel === "a" ? "Ox" : vowel === "i" ? "Eat" : vowel === "u" ? "Wet" : vowel === "e" ? "Cage" : "Oat", true);
}

function japaneseWord(word) {
  const romaji = japaneseRomaji(word).replace(/[^a-z]/g, "");
  const out = [];
  let i = 0;
  while (i < romaji.length) {
    const rest = romaji.slice(i);
    const tri = rest.slice(0, 3);
    const pair = rest.slice(0, 2);
    const c = rest[0];
    if (tri === "kya" || tri === "kyu" || tri === "kyo") { out.push(obj("Cage", false), japaneseVowel(tri[2])); i += 3; continue; }
    if (tri === "gya" || tri === "gyu" || tri === "gyo") { out.push(obj("Cage", false), japaneseVowel(tri[2])); i += 3; continue; }
    if (tri === "hya" || tri === "hyu" || tri === "hyo") { out.push(obj("Cage", false), japaneseVowel(tri[2])); i += 3; continue; }
    if (tri === "sha" || tri === "shu" || tri === "sho") { out.push(obj("Church", false), japaneseVowel(tri[2])); i += 3; continue; }
    if (tri === "chi") { out.push(obj("Church", false), japaneseVowel("i")); i += 3; continue; }
    if (tri === "tsu") { out.push(obj("Size", false), japaneseVowel("u")); i += 3; continue; }
    if (tri === "cha" || tri === "chu" || tri === "cho") { out.push(obj("Church", false), japaneseVowel(tri[2])); i += 3; continue; }
    if (pair === "ny" || pair === "ry" || pair === "my" || pair === "by" || pair === "py") {
      out.push(obj(pair[0] === "n" ? "New" : pair[0] === "r" ? "Roar" : "Bump", false));
      if (/[auo]/.test(rest[2] || "")) { out.push(obj(rest[2] === "a" ? "Ox" : rest[2] === "u" ? "Wet" : "Oat", true)); i += 3; }
      else { out.push(obj("Eat", true)); i += 2; }
      continue;
    }
    if (pair === "fu") { out.push(obj("Fave", false), obj("Wet", true)); i += 2; continue; }
    if (pair === "ch" || pair === "sh") { out.push(obj("Church")); i += 2; continue; }
    if (pair === "ts") { out.push(obj("Size")); i += 2; continue; }
    if ((c === "k" || c === "g" || c === "t" || c === "d" || c === "p" || c === "b" || c === "m" || c === "s" || c === "n") && rest[1] === c) { i += 1; continue; }
    if (c === "j") { out.push(obj("Church")); i += 1; continue; }
    if (c === "k" || c === "g" || c === "h") { out.push(obj("Cage", false)); i += 1; continue; }
    if (c === "s" || c === "z") { out.push(obj("Size", false)); i += 1; continue; }
    if (c === "t" || c === "d") { out.push(obj("Told", false)); i += 1; continue; }
    if (c === "n") { out.push(obj("New", false)); i += 1; continue; }
    if (c === "b" || c === "p" || c === "m") { out.push(obj("Bump", false)); i += 1; continue; }
    if (c === "r") { out.push(obj("Roar", false)); i += 1; continue; }
    if (c === "w") { out.push(obj("Wet", false)); i += 1; continue; }
    if (c === "y") { out.push(obj("Eat", true)); i += 1; continue; }
    if (c === "f" || c === "v") { out.push(obj("Fave", false)); i += 1; continue; }
    if (c === "a") { out.push(obj("Ox", true)); i += 1; continue; }
    if (c === "e") { out.push(obj("Cage", true)); i += 1; continue; }
    if (c === "i") { out.push(obj("Eat", true)); i += 1; continue; }
    if (c === "o") { out.push(obj("Oat", true)); i += 1; continue; }
    if (c === "u") { out.push(obj("Wet", true)); i += 1; continue; }
    i += 1;
  }
  return out.length ? out : [obj("Ox", true)];
}

/** Resolves the lyric language: explicit hint, Japanese text, then en/es/pt guess. */
export function detectLipsyncLang(text, hint = "") {
  const explicit = String(hint || "").toLowerCase();
  if (["en", "es", "pt", "ja"].includes(explicit)) return explicit;
  const value = String(text ?? "");
  if (isJapaneseText(value)) return "ja";
  const lower = value.toLowerCase();
  const score = { en: 0, es: 0, pt: 0 };
  score.es += 3 * (lower.match(/[ñ¿¡]/g) || []).length;
  score.pt += 3 * (lower.match(/[ãõ]/g) || []).length + 2 * (lower.match(/ç/g) || []).length + (lower.match(/[êôà]/g) || []).length;
  const accents = (lower.match(/[áéíóú]/g) || []).length;
  score.es += accents; score.pt += accents;
  const EN = /\b(?:the|and|you|i|to|of|in|that|it|is|was|for|on|with|as|his|they|be|this|have|from|or|one|had|by|word|but|not|what|all|were|we|when|your|can|said|there|use|an|each|which|she|do|how|their|if|will|up|other|about|out|many|then|them|these|so|some|her|would|make|like|him|into|time|has|look|two|more|write|go|see|number|no|way|could|people|my|than|first|water|been|call|who|oil|its|now|find|long|down|day|did|get|come|made|may|part)\b/gi;
  const ES = /\b(?:el|la|los|las|de|que|y|en|un|una|por|con|para|como|pero|más|sus|le|ya|o|este|sí|porque|esta|entre|cuando|muy|sin|sobre|también|me|hasta|hay|donde|quien|desde|todo|nos|durante|todos|uno|les|ni|contra|otros|ese|eso|ante|ellos|e|esto|mí|antes|algunos|qué|unos|yo|otro|otras|otra|él|tanto|esa|estos|mucho|quienes|nada|muchos|cuál|poco|ella|estar|estas|algunas|algo|nosotros|mi|mis|tú|te|ti|tu|tus|ellas|nosotras|vosotros|vosotras|os|mío|mía|tuyo|suyo)\b/gi;
  const PT = /\b(?:o|a|os|as|de|que|e|do|da|em|um|uma|para|com|não|uma|por|mais|mas|como|ao|ele|das|à|seu|sua|ou|quando|muito|nos|já|eu|também|só|pelo|pela|até|isso|ela|entre|era|depois|sem|mesmo|aos|ter|seus|quem|nas|me|esse|eles|estão|você|tinha|foram|essa|num|nem|suas|meu|às|minha|numa|pelos|elas|havia|seja|qual|será|nós|tenho|lhe|deles|essas|esses|pelas|este|fosse|dele|tu|te|vocês|vos|lhes|meus|minhas|teu|tua|teus|tuas|nosso|nossa|nossos|nossas|dela|delas|esta|estes|estas|aquele|aquela|aqueles|aquelas|isto|aquilo|estou|está|somos|são|era|eram)\b/gi;
  score.en += (lower.match(EN) || []).length;
  score.es += (lower.match(ES) || []).length;
  score.pt += (lower.match(PT) || []).length;
  let best = "en";
  for (const lang of ["es", "pt"]) if (score[lang] > score[best]) best = lang;
  return best;
}

/**
 * One lyric syllable as an ordered list of visemes: [{viseme, vowel}].
 * Supports English, Spanish, Brazilian Portuguese and Japanese romaji/kana
 * (kanji with no kana falls back to a neutral Ox vowel).
 */
function mergeAdjacent(visemes) {
  const out = [];
  for (const item of visemes) {
    const last = out[out.length - 1];
    if (last && last.viseme === item.viseme) last.vowel = last.vowel || item.vowel;
    else out.push({ ...item });
  }
  return out;
}

export function syllableToVisemes(text, lang = "en") {
  const source = String(text ?? "").trim();
  if (!source) return [obj("Ox", true)];
  if (lang === "ja") {
    const cleaned = source.replace(/<[^>]*>/g, "").replace(/[#^*%$/§=+~.,!?;:"'()\[\]{}]/g, "");
    if (!cleaned) return [obj("Ox", true)];
    if (/[\u3400-\u9fff]/.test(cleaned) && !/[\u3040-\u30ff]/.test(cleaned)) return [obj("Ox", true)];
    return mergeAdjacent(japaneseWord(cleaned));
  }
  if (lang === "es" || lang === "pt") {
    const cleaned = normalizeLetters(source, lang);
    const word = cleaned.split(/\s+/).filter(Boolean).pop() || cleaned;
    if (!word) return [obj("Ox", true)];
    return mergeAdjacent(lang === "pt" ? portugueseWord(word) : spanishWord(word));
  }
  const cleaned = normalizeLetters(source, "en");
  if (!cleaned) return [obj("Ox", true)];
  return mergeAdjacent(englishWord(cleaned));
}

function slideNote(lyric) {
  const text = String(lyric ?? "").trim();
  return text === "+" || text === "+#" || text.startsWith("+");
}

function cleanLyricForLipsync(lyric) {
  return String(lyric ?? "")
    .replace(/<[^>]*>/g, "")
    .replace(/[#^*%$/§=~.,!?;:"'()\[\]{}]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function splitOnsetCoda(visemes) {
  if (!visemes.length) return { onset: [], nucleus: [obj("Ox", true)], coda: [] };
  const firstVowel = visemes.findIndex((item) => item.vowel);
  if (firstVowel === -1) {
    // Consonant-only like "hmm" or "shh": the last consonant is held as nucleus.
    return { onset: visemes.slice(0, -1), nucleus: [visemes[visemes.length - 1]], coda: [] };
  }
  let lastVowel = firstVowel;
  for (let i = firstVowel + 1; i < visemes.length; i += 1) if (visemes[i].vowel) lastVowel = i;
  return {
    onset: visemes.slice(0, firstVowel),
    nucleus: [visemes[firstVowel]],
    coda: visemes.slice(lastVowel + 1).filter((item) => !item.vowel),
  };
}

function makeRng(seed) {
  let state = (seed >>> 0) || 1;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function buildChains(notes, lang) {
  const sorted = [...(notes || [])].filter((note) => Number.isFinite(note.startMs) && Number.isFinite(note.endMs) && note.endMs > note.startMs)
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const chains = [];
  for (const note of sorted) {
    const text = cleanLyricForLipsync(note.lipsyncText ?? note.lyric ?? "");
    if (slideNote(note.lyric) && chains.length && chains[chains.length - 1].notes.length) {
      chains[chains.length - 1].notes.push(note);
      continue;
    }
    chains.push({ notes: [note], text });
  }
  return chains.map((chain) => {
    const first = chain.notes[0];
    const last = chain.notes[chain.notes.length - 1];
    const text = chain.text || cleanLyricForLipsync(first.lyric);
    const visemes = text ? syllableToVisemes(text, lang) : [obj("Ox", true)];
    const { onset, nucleus, coda } = splitOnsetCoda(visemes);
    const lastText = cleanLyricForLipsync(last.lyric);
    const finalVisemes = slideNote(lastText) && chain.notes.length > 1 ? splitOnsetCoda(visemes) : { onset, nucleus, coda };
    return {
      startMs: first.startMs,
      endMs: last.endMs,
      onset: finalVisemes.onset,
      nucleus: finalVisemes.nucleus,
      coda: finalVisemes.coda,
    };
  });
}

function scheduleChain(chain, frameCount, frameMap, allNames) {
  const rawStart = Math.max(0, Math.round((chain.startMs / 1000) * LIPSYNC_FPS));
  const rawEnd = Math.max(rawStart + 1, Math.round((chain.endMs / 1000) * LIPSYNC_FPS));
  const start = Math.min(frameCount, rawStart);
  const end = Math.min(frameCount, rawEnd);
  const length = end - start;
  const onset = chain.onset;
  const coda = chain.coda;
  const nucleus = chain.nucleus.length ? chain.nucleus[0].viseme : "Ox";
  const maxSide = Math.floor(length * 0.45);
  const onsetFrames = onset.map(() => 2);
  const codaFrames = coda.map(() => 2);
  let totalSide = onsetFrames.reduce((a, b) => a + b, 0) + codaFrames.reduce((a, b) => a + b, 0);
  const shrink = (list) => {
    for (let i = list.length - 1; i >= 0 && totalSide > maxSide; i -= 1) {
      if (list[i] > 1) { list[i] -= 1; totalSide -= 1; }
    }
    for (let i = list.length - 1; i >= 0 && totalSide > maxSide; i -= 1) {
      if (list[i] > 0) { totalSide -= list[i]; list[i] = 0; }
    }
  };
  if (totalSide > maxSide) shrink(codaFrames);
  if (totalSide > maxSide) shrink(onsetFrames);
  let cursor = start;
  const place = (viseme, count) => {
    for (let i = 0; i < count && cursor < end; i += 1) {
      frameMap.set(cursor, viseme);
      allNames.add(viseme);
      cursor += 1;
    }
  };
  for (let i = 0; i < onset.length; i += 1) place(onset[i].viseme, onsetFrames[i]);
  const codaStart = Math.max(cursor + 1, end - codaFrames.reduce((a, b) => a + b, 0));
  const nucleusEnd = Math.min(end, Math.max(cursor + 1, codaStart));
  while (cursor < nucleusEnd) {
    frameMap.set(cursor, nucleus);
    cursor += 1;
  }
  allNames.add(nucleus);
  let codaCursor = end - codaFrames.reduce((a, b) => a + b, 0);
  for (let i = 0; i < coda.length; i += 1) {
    for (let f = 0; f < codaFrames[i] && codaCursor < end; f += 1) {
      frameMap.set(codaCursor, coda[i].viseme);
      allNames.add(coda[i].viseme);
      codaCursor += 1;
    }
  }
  return { start, end, lastViseme: coda.length ? coda[coda.length - 1].viseme : nucleus, lastStart: coda.length ? Math.max(start, end - codaFrames.reduce((a, b) => a + b, 0)) : start };
}

/**
 * Builds one lip-sync part's sparse delta frame stream.
 * lines: [{startMs, endMs, lyric, lipsyncText}] in final MIDI time.
 */
export function buildLipsyncPart(lines, { durationSec = 0, partIndex = 0, lang = "en", silent = false } = {}) {
  const seconds = Number(durationSec);
  const frameCount = Math.max(1, Math.min(36000, Math.ceil((Number.isFinite(seconds) && seconds > 0 ? seconds : 0) * LIPSYNC_FPS)));
  if (silent || !Array.isArray(lines) || !lines.filter((line) => Number.isFinite(line.startMs)).length) {
    return { visemeNames: ["Blink"], frameCount, events: Array.from({ length: frameCount }, () => []), frames: Array.from({ length: frameCount }, () => []) };
  }
  const chains = buildChains(lines, lang);
  if (!chains.length) {
    return { visemeNames: ["Blink"], frameCount, events: Array.from({ length: frameCount }, () => []), frames: Array.from({ length: frameCount }, () => []) };
  }
  const frameMap = new Map();
  const allNames = new Set();
  const scheduled = chains.map((chain) => scheduleChain(chain, frameCount, frameMap, allNames));
  // Fill short gaps (<=100ms) so the mouth holds the last shape until crossfade.
  for (let i = 0; i + 1 < scheduled.length; i += 1) {
    const gapMs = chains[i + 1].startMs - chains[i].endMs;
    if (gapMs > 100) continue;
    for (let f = scheduled[i].end; f < Math.min(scheduled[i + 1].start, frameCount); f += 1) {
      if (!frameMap.has(f)) frameMap.set(f, scheduled[i].lastViseme);
    }
  }
  // Desired dense weights by viseme name: per-frame primary + crossfade + fade.
  const desired = Array.from({ length: frameCount }, () => ({}));
  const primaries = Array.from({ length: frameCount }, () => "");
  for (const [f, name] of frameMap.entries()) {
    if (f < 0 || f >= frameCount) continue;
    primaries[f] = name;
    desired[f][name] = PEAK_MOUTH_WEIGHT;
  }
  // Pre-open one frame at half weight when the mouth was closed.
  for (const item of scheduled) {
    const f = item.start;
    if (f > 0 && f < frameCount && !primaries[f - 1]) desired[f - 1][primaries[f] || item.lastViseme] = 68;
  }
  // Crossfade one frame at each adjacent viseme change.
  for (let f = 1; f < frameCount; f += 1) {
    const prev = primaries[f - 1];
    const curr = primaries[f];
    if (prev && curr && prev !== curr) {
      desired[f - 1][prev] = 68;
      desired[f][curr] = 68;
      if (f + 1 < frameCount && primaries[f + 1] === curr) desired[f + 1][curr] = PEAK_MOUTH_WEIGHT;
    }
  }
  // Fade out over 3 frames after a chain when the gap to the next is >100ms or at song end.
  for (let i = 0; i < scheduled.length; i += 1) {
    const item = scheduled[i];
    const next = scheduled[i + 1];
    const gapMs = next ? chains[i + 1].startMs - chains[i].endMs : Infinity;
    if (gapMs <= 100) continue;
    const f = item.end;
    if (f >= frameCount) continue;
    const name = frameMap.get(f - 1) || item.lastViseme;
    if (f - 1 >= 0) desired[f - 1][name] = PEAK_MOUTH_WEIGHT;
    if (f < frameCount) desired[f][name] = 90;
    if (f + 1 < frameCount) desired[f + 1][name] = 45;
    if (f + 2 < frameCount) delete desired[f + 2][name];
  }
  // Ensure closed between notes: clear stale primaries in long gaps.
  for (let i = 0; i < scheduled.length; i += 1) {
    const item = scheduled[i];
    const next = scheduled[i + 1];
    const gapMs = next ? chains[i + 1].startMs - chains[i].endMs : Infinity;
    if (gapMs > 100) {
      const limit = Math.min(frameCount, next ? next.start : frameCount);
      for (let f = Math.max(0, item.end + 2); f < limit; f += 1) {
        if (!desired[f]) continue;
        for (const name of Object.keys(desired[f])) if (name !== "Blink") delete desired[f][name];
      }
    }
  }
  // Deterministic Blink schedule (3.5-5.5s apart, seeded per part/duration).
  const rng = makeRng((Math.round(Number(seconds || 0) * 1000) + 17) * 2654435761 + (partIndex + 1) * 40503);
  const blinkCurve = [40, 160, 250, 180, 50, 0];
  let blinkAt = 3.5 + rng() * 2;
  if (blinkAt >= Math.max(0.2, Number(seconds || 0)) && frameCount > 1) blinkAt = Math.max(0, Math.min(0.4, (frameCount - 2) / LIPSYNC_FPS));
  while (blinkAt * LIPSYNC_FPS < frameCount) {
    const startFrame = Math.round(blinkAt * LIPSYNC_FPS);
    for (let i = 0; i < blinkCurve.length; i += 1) {
      const f = startFrame + i;
      if (f < 0 || f >= frameCount) continue;
      desired[f].Blink = Math.max(desired[f].Blink || 0, blinkCurve[i]);
      if (blinkCurve[i] > 0) allNames.add("Blink");
    }
    if (blinkCurve[blinkCurve.length - 1] === 0) allNames.add("Blink");
    blinkAt += 3.5 + rng() * 2;
  }
  if (!allNames.size) allNames.add("Blink");
  const visemeNames = [
    ...(allNames.has("Blink") ? ["Blink"] : []),
    ...MOUTH_VISEMES.filter((stem) => allNames.has(stem)).flatMap((stem) => [`${stem}_hi`, `${stem}_lo`]),
  ].sort();
  const namesFinal = visemeNames.length ? visemeNames : ["Blink"];
  const nameIndex = new Map(namesFinal.map((name, index) => [name, index]));
  const state = new Map(namesFinal.map((name) => [name, 0]));
  const confirmZero = new Set();
  const events = [];
  const frames = [];
  for (let f = 0; f < frameCount; f += 1) {
    const list = [];
    const desiredNames = desired[f] || {};
    for (let idx = 0; idx < namesFinal.length; idx += 1) {
      const name = namesFinal[idx];
      const isMouth = MOUTH_VISEMES.some((stem) => name.startsWith(`${stem}_`));
      const stem = isMouth ? name.slice(0, name.lastIndexOf("_")) : name;
      const want = Math.max(0, Math.min(255, Math.round(Number(desiredNames[stem] || 0))));
      const prevState = state.get(name);
      if (want !== prevState) {
        list.push({ index: idx, name, weight: want });
        state.set(name, want);
        if (want === 0 && prevState > 0) confirmZero.add(name);
        else if (want > 0) confirmZero.delete(name);
      } else if (want === 0 && confirmZero.has(name)) {
        list.push({ index: idx, name, weight: 0 });
        confirmZero.delete(name);
      }
    }
    events.push(list);
  }
  const dense = [];
  const running = new Map(namesFinal.map((name) => [name, 0]));
  for (let f = 0; f < frameCount; f += 1) {
    for (const event of events[f]) running.set(event.name, event.weight);
    const active = [];
    for (const name of namesFinal) {
      const weight = running.get(name);
      if (weight > 0) active.push([name, weight]);
    }
    dense.push(active);
  }
  return { visemeNames: namesFinal, frameCount, events, frames: dense };
}
