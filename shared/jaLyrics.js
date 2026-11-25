// Japanese lyrics for the vocals model.
//
// The model and the aligner only read a–z and '. Kana and kanji are turned
// into romaji first, in the Hepburn spelling the Japanese songs were written
// in: おう stays "ou" (toukyou), おお stays "oo" (oosaka), and a ー repeats the
// vowel (wanpiisu, keeki). No macrons. っ doubles the next consonant, and ん
// is "n" (with ' before a vowel or y). Particles are written as the Japanese
// customs write them: は wa, へ e, を wo. A verb keeps its endings in one word
// (tokete, shinjiteru, waratta), as those songs write it.
//
// Syllables follow the kana: a small kana, っ, ん or ー hangs on the kana
// before it, so パラッパ is pa-rap-pa, ワンピース is wan-pii-su, かわいい is
// ka-wa-i-i, さんぽ is san-po and きっと is kit-to. ん is part of the kana
// before it, not a syllable of its own.
//
// Kanji readings come from the IPADIC dictionary (electron/jaRomaji.cjs). This
// file only spells a reading it has already been given, so the page can show
// kana and the chart can be written without loading the dictionary.

import { toHiragana, toRomaji } from "wanakana";

// Small kana, the double consonant, ん and the long-vowel mark attach to the
// kana before them. A full-size う does not: とう is to-u, while トー is too.
const ATTACH = new Set("ぁぃぅぇぉゃゅょゎっんーァィゥェォャュョヮッンー".split(""));

// A few small-kana groups the kana converter spells differently from Hepburn.
const UNIT_ROMAJI = {
  ファ: "fa", フィ: "fi", フェ: "fe", フォ: "fo", フュ: "fyu",
  ふぁ: "fa", ふぃ: "fi", ふぇ: "fe", ふぉ: "fo", ふゅ: "fyu",
  ヴァ: "va", ヴィ: "vi", ヴェ: "ve", ヴォ: "vo",
  ゔぁ: "va", ゔぃ: "vi", ゔぇ: "ve", ゔぉ: "vo",
  ディ: "di", でぃ: "di",
  ジェ: "jie", じぇ: "jie",
};

const GEMINATE_ROW = [
  ["k", "かきくけこカキクケコ"],
  ["g", "がぎぐげごガギグゲゴ"],
  ["s", "さしすせそサシスセソ"],
  ["z", "ざずぜぞザズゼゾ"],
  ["t", "たちつてとタチツテト"],
  ["d", "だでどダデド"],
  ["n", "なにぬねのナニヌネノ"],
  ["h", "はひへほハヒヘホ"],
  ["b", "ばびぶべぼバビブベボ"],
  ["p", "ぱぴぷぺぽパピプペポ"],
  ["m", "まみむめもマミムメモ"],
  ["r", "らりるれろラリルレロ"],
];

const ONSETS = ["ch", "sh", "ts", "ky", "gy", "ny", "hy", "by", "py", "my", "ry", "jy", "fy", "dy", "ty", "k", "g", "s", "z", "t", "d", "n", "h", "b", "p", "m", "r", "w", "y", "f", "j", "v", "c"];
const VOWELS = new Set(["a", "e", "i", "o", "u"]);

function isKanaOrKanji(char) {
  const code = char.codePointAt(0);
  return (code >= 0x3040 && code <= 0x30ff) || (code >= 0x31f0 && code <= 0x31ff) || (code >= 0x3400 && code <= 0x9fff);
}

// True when the letters are mostly kana or kanji, so a name in an English
// line does not flip the whole song.
export function isJapaneseText(text) {
  const letters = [...String(text ?? "")].filter((char) => /\p{L}/u.test(char));
  if (!letters.length) return false;
  let japanese = 0;
  for (const char of letters) if (isKanaOrKanji(char)) japanese += 1;
  return japanese > 0 && japanese * 2 >= letters.length;
}

function hasKanji(text) {
  return /[\u3400-\u9fff]/.test(String(text ?? ""));
}

// One piece per kana, with the marks that belong to it stuck on.
export function kanaUnits(kana) {
  const units = [];
  for (const char of String(kana ?? "")) {
    if (units.length && ATTACH.has(char)) units[units.length - 1] += char;
    else if (char.trim()) units.push(char);
  }
  return units;
}

// The consonant っ doubles. ち is "t" (matchi), not the "c" its spelling
// starts with; ふ is "f"; じ is "j".
function geminateLetter(nextUnit) {
  const core = [...String(nextUnit ?? "")].filter((char) => !"っッー".includes(char)).join("");
  const base = [...core][0] || "";
  if ("ふフ".includes(base)) return "f";
  if ("じジぢヂ".includes(base)) return "j";
  for (const [letter, row] of GEMINATE_ROW) if (row.includes(base)) return letter;
  const spelled = toRomaji(core).toLowerCase();
  return spelled[0] || "";
}

function unitRomaji(unit, next) {
  const doubled = /[っッ]/.test(unit);
  const long = unit.includes("ー");
  const core = [...unit].filter((char) => !"っッー".includes(char)).join("");
  let spelled = UNIT_ROMAJI[core] || toRomaji(core).toLowerCase();
  if (long && spelled) {
    const last = spelled[spelled.length - 1];
    if (VOWELS.has(last)) spelled += last;
  }
  if (doubled && next) spelled += geminateLetter(next);
  return spelled;
}

// A dictionary reading (katakana) split the way the kana units spell it.
export function readingSyllables(reading) {
  const units = kanaUnits(reading);
  const syllables = [];
  for (let i = 0; i < units.length; i += 1) {
    const spelled = unitRomaji(units[i], units[i + 1]);
    if (spelled) syllables.push(spelled);
  }
  return syllables.length ? syllables : [""];
}

function matchOnset(text) {
  for (const onset of ONSETS) {
    if (!text.startsWith(onset)) continue;
    if (VOWELS.has(text[onset.length])) return onset;
  }
  return "";
}

// A consonant that closes the syllable before it: the extra letter of a
// double (kit-to) or the t before chi (mat-chi).
function isGeminate(text, index) {
  const consonant = text[index];
  const rest = text.slice(index + 1);
  if (!rest) return false;
  if (consonant === "t" && (rest.startsWith("ch") || rest.startsWith("ts"))) return true;
  return rest[0] === consonant && Boolean(matchOnset(rest));
}

// Romaji back into the same syllables. A repeated vowel stays in the syllable
// only after a consonant (pii, kee); いい and おう stay separate (i-i, o-u).
export function syllabifyRomaji(word) {
  const raw = String(word ?? "");
  const match = raw.match(/^([^A-Za-z']*)([A-Za-z']*)([^A-Za-z']*)$/);
  if (!match) return [raw];
  const [, prefix, core, suffix] = match;
  if (!core) return [raw];
  const lower = core.toLowerCase();
  const parts = [];
  let index = 0;
  const push = (piece) => { if (piece) parts.push(piece); };
  while (index < lower.length) {
    const char = lower[index];
    if (char === "'") {
      if (parts.length) parts[parts.length - 1] += core[index];
      index += 1;
      continue;
    }
    if (isGeminate(lower, index)) {
      if (parts.length) parts[parts.length - 1] += core[index];
      index += 1;
      continue;
    }
    if (char === "n") {
      const next = lower[index + 1];
      const startsMora = next && (VOWELS.has(next) || next === "y");
      if (!startsMora) {
        const piece = core[index] + (lower[index + 1] === "'" ? core[index + 1] : "");
        if (parts.length) parts[parts.length - 1] += piece;
        else push(piece);
        index += piece.length;
        continue;
      }
    }
    const onset = matchOnset(lower.slice(index));
    if (onset || VOWELS.has(char)) {
      const start = index;
      index += onset.length;
      const vowel = lower[index];
      if (!vowel || !VOWELS.has(vowel)) {
        push(core[start]);
        index = start + 1;
        continue;
      }
      index += 1;
      if (onset && lower[index] === vowel) index += 1;
      push(core.slice(start, index));
      continue;
    }
    push(core[index]);
    index += 1;
  }
  if (!parts.length) return [raw];
  parts[0] = prefix + parts[0];
  parts[parts.length - 1] += suffix;
  return parts;
}

// One note's romaji as hiragana. A consonant at the end (other than n) is the
// っ that closes that syllable: rap → らっ, kit → きっ. n is ん, which the
// kana converter already writes.
export function syllableToKana(syllable) {
  const text = String(syllable ?? "");
  const coda = text.match(/^(.*?)([ksthfbpmyrwjgz])$/i);
  if (coda && coda[1] && /[aeiou]/i.test(coda[1])) return toHiragana(coda[1]) + "っ";
  return toHiragana(text);
}

function particleRomaji(token) {
  if (token.pos !== "助詞") return "";
  const surface = token.surface_form;
  if (surface === "は" || surface === "ハ") return "wa";
  if (surface === "へ" || surface === "ヘ") return "e";
  if (surface === "を" || surface === "ヲ") return "wo";
  return "";
}

// IPADIC splits some katakana words (パ + ラッパ). Sung, that is one word.
function mergeKanaTokens(tokens) {
  const merged = [];
  for (const token of tokens) {
    const previous = merged[merged.length - 1];
    const kana = /^[\u30a0-\u30ffー]+$/.test(token.surface_form);
    const previousKana = previous && /^[\u30a0-\u30ffー]+$/.test(previous.surface_form);
    if (kana && previousKana && token.pos !== "助詞" && previous.pos !== "助詞") {
      previous.surface_form += token.surface_form;
      previous.reading = `${previous.reading || ""}${token.reading || ""}`;
      continue;
    }
    merged.push({ ...token });
  }
  return merged;
}

function tokenKana(token) {
  const reading = token.reading && token.reading !== "*" ? token.reading : "";
  return reading || (/^[\u3040-\u30ffー]+$/.test(token.surface_form) ? token.surface_form : "");
}

// A verb or adjective and the endings after it are one sung word: 溶け+て,
// 信じ+てる, 笑っ+た, 知ら+なかっ+た. A helper verb after て stays its own
// word (mite iru). A word ending in っ always takes the next one, which
// carries the consonant it doubles.
function joinVerbEndings(tokens) {
  const words = [];
  let verbal = false;
  let previous = null;
  for (const token of tokens) {
    const word = words[words.length - 1];
    const ending = token.pos === "助動詞"
      || (token.pos === "助詞" && token.pos_detail_1 === "接続助詞")
      || (token.pos === "動詞" && token.pos_detail_1 === "非自立" && previous?.pos_detail_1 !== "接続助詞");
    const doubled = word && /[っッ]$/.test(word.reading || "");
    if (word && tokenKana(token) && (doubled || (verbal && ending))) {
      word.surface_form += token.surface_form;
      word.reading = `${word.reading}${tokenKana(token)}`;
    } else {
      words.push({ ...token, reading: tokenKana(token) });
      verbal = token.pos === "動詞" || token.pos === "形容詞";
    }
    previous = token;
  }
  return words;
}

function morphemeFromToken(token) {
  const surface = String(token.surface_form ?? "");
  const particle = particleRomaji(token);
  if (particle) return { surface, romaji: particle, syllables: [particle] };
  const reading = token.reading && token.reading !== "*" ? token.reading : "";
  const kana = reading || (/[\u3040-\u30ff]/.test(surface) ? surface : "");
  if (!kana) return { surface, romaji: surface, syllables: surface.trim() ? [surface] : [] };
  const syllables = readingSyllables(kana).filter(Boolean);
  return { surface, romaji: syllables.join(""), syllables };
}

function lineFromTokens(body, tokens) {
  const morphemes = [];
  let romaji = "";
  for (const token of joinVerbEndings(mergeKanaTokens(tokens))) {
    const piece = morphemeFromToken(token);
    if (!piece.romaji) continue;
    // An opening bracket hangs on the word after it; a closing one and other
    // marks hang on the word before.
    const opening = /^[(（「『\[]+$/.test(piece.surface);
    const mark = !opening && (token.pos === "記号" || /^[\s、。！？!?.,…・)）」』\]]+$/.test(piece.surface));
    const glued = mark || /[(（「『\[]$/.test(romaji);
    romaji = romaji && !glued ? `${romaji} ${piece.romaji}` : `${romaji}${piece.romaji}`;
    if (piece.syllables.length && !mark && !opening) morphemes.push(piece);
  }
  return { romaji: romaji.replace(/ +/g, " ").trim(), morphemes };
}

function lineFromKana(body) {
  const morphemes = [];
  const words = [];
  for (const word of String(body).trim().split(/\s+/)) {
    if (!word) continue;
    if (!/[\u3040-\u30ff\u3400-\u9fff]/.test(word)) {
      words.push(word);
      continue;
    }
    const syllables = readingSyllables(word).filter(Boolean);
    const romaji = syllables.join("");
    words.push(romaji);
    morphemes.push({ surface: word, romaji, syllables });
  }
  return { romaji: words.join(" "), morphemes };
}

function splitStamp(line) {
  const match = String(line).match(/^((?:\s*\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\])+)([\s\S]*)$/);
  if (!match) return { prefix: "", lead: "", body: String(line) };
  const lead = match[2].match(/^\s*/)?.[0] || "";
  return { prefix: match[1], lead, body: match[2].slice(lead.length) };
}

// Pasted lyrics → the romaji the model reads, plus the morphemes it came
// from (so a note can be put back in the original writing). `tokenize` reads
// one line with the dictionary; without it, kanji can't be read.
export function convertLyricText(text, tokenize = null) {
  const source = String(text ?? "");
  const morphemes = [];
  const lines = source.split(/\r?\n/).map((line) => {
    const { prefix, lead, body } = splitStamp(line);
    // Any line with kana or kanji is read, also one that is mostly English.
    if (!/[\u3040-\u30ff\u3400-\u9fff]/.test(body)) return line;
    if (hasKanji(body) && !tokenize) {
      const error = new Error("Japanese readings need the dictionary.");
      error.code = "desktop";
      throw error;
    }
    const converted = tokenize ? lineFromTokens(body, tokenize(body)) : lineFromKana(body);
    morphemes.push(...converted.morphemes);
    return `${prefix}${lead}${converted.romaji}`;
  });
  return { text: lines.join("\n"), original: source, readings: morphemes };
}

function lyricMarks(lyric) {
  let text = String(lyric ?? "");
  const talky = /[#^*]$/.test(text);
  text = text.replace(/[#^*]+$/g, "");
  const slide = text === "+" || text === "+-";
  const hyphen = text.endsWith("=");
  const join = text.endsWith("-") || hyphen;
  const core = slide ? "" : text.replace(/[+\-=]+$/g, "").replace(/^\$/g, "");
  return { core, join, hyphen, talky, slide };
}

function withMarks(core, marks) {
  if (marks.slide) return marks.talky ? "+#" : "+";
  return `${core}${marks.hyphen ? "=" : marks.join ? "-" : ""}${marks.talky ? "#" : ""}`;
}

function noteLetters(lyric) {
  return lyricMarks(lyric).core.toLowerCase();
}

// The take's notes in the writing the player sees. Romaji is what was
// generated. Kana is one hiragana group per note. Original puts the
// morpheme's own writing on its first note and continues the rest with "-",
// the same join the other languages use; a word whose romaji was edited so
// it no longer matches falls back to kana.
export function applyLyricScript(vocals, script, readings = null) {
  if (!vocals?.lines || script !== "kana" && script !== "original") return vocals;
  const useOriginal = script === "original" && Array.isArray(readings) && readings.length > 0;
  let readingIndex = 0;
  const lines = vocals.lines.map((line) => {
    if (!Array.isArray(line.notes)) return line;
    const runs = wordRuns(line.notes);
    const nextNotes = line.notes.map((note) => note.slice());
    for (const run of runs) {
      const letters = run.map((item) => noteLetters(item.lyric)).join("");
      // The next few words of the lyrics, so a word the take left out or
      // added doesn't put every word after it out of step.
      let reading = null;
      if (useOriginal) {
        for (let i = readingIndex; i < Math.min(readings.length, readingIndex + 8); i += 1) {
          if (letters === String(readings[i].romaji || "").toLowerCase()) {
            reading = readings[i];
            readingIndex = i + 1;
            break;
          }
        }
      }
      const matches = Boolean(reading);
      const wordNotes = run.filter((item) => lyricMarks(item.lyric).core);
      wordNotes.forEach((item, index) => {
        const marks = lyricMarks(item.lyric);
        const last = index === wordNotes.length - 1;
        if (!matches) {
          nextNotes[item.index][3] = withMarks(syllableToKana(marks.core), marks);
          return;
        }
        // The morpheme's own writing goes on its first note. The notes after
        // it continue the word ("-"); the last one doesn't run into the next.
        if (index === 0) {
          nextNotes[item.index][3] = withMarks(reading.surface, { ...marks, join: !last, hyphen: false });
        } else {
          nextNotes[item.index][3] = withMarks("", { ...marks, join: !last, hyphen: false, slide: false });
        }
      });
    }
    return { ...line, notes: nextNotes };
  });
  return { ...vocals, lines };
}

// Notes that belong to one sung word: a "-" or "=" runs into the next note,
// and a slide in the middle of a word stays with it.
function wordRuns(notes) {
  const runs = [];
  let run = [];
  const close = () => {
    if (run.some((item) => lyricMarks(item.lyric).core)) runs.push(run);
    run = [];
  };
  notes.forEach((note, index) => {
    const lyric = String(note[3] ?? "");
    const marks = lyricMarks(lyric);
    if (marks.slide) {
      if (run.length) run.push({ index, lyric });
      return;
    }
    if (!marks.core) return;
    run.push({ index, lyric });
    if (!marks.join) close();
  });
  close();
  return runs;
}
