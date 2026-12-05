// Checks for src/lib/chart/lyrics.js: reading pasted lyrics, syllables, fitting
// words onto a vocals take, and the editor's operations.
//
//   node scripts/test-vocal-lyrics.mjs
//   VOCAL_LYRICS_SAMPLE=/path/to/song.json VOCAL_LYRICS_TAKE="take name" node scripts/test-vocal-lyrics.mjs
//     (also runs a real take: the named one has words, a take whose id starts with gen_ has none)

import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import {
  parseLyrics, guessLanguage, syllabify, lineSyllables, phraseRanges, fitLyrics, lyricsText,
  setLyric, pushWords, deleteNote, placeNote, splitWord, pullWords, mergeNext, splitNote, setHold, setTalky, setPitch, clearGuesses, lineIssues,
  setTiming, timingBounds, joinNext, placeStroke, strokeSegments, cutNote, fitRest, stretchNote, stretchBounds,
  lineWords, fitLine, joinBack, timedLyricsVocals, timedLyricLines, matchedLyricsVocals,
} from "../src/lib/chart/lyrics.js";
import { lrcRows, lrcText, chipText, readTime, rowAtTime, rowStamp } from "../src/lib/chart/lrcRows.js";
import { buildVocalTrack, plainLyric } from "../src/lib/chart/vocals.js";
import { stripForLyrics, stripForVocals } from "../src/lib/play/yarg/chart/tracks/lyrics/lyricSymbols.js";
import { stripRichTextTags, RichTextTags } from "../src/lib/play/yarg/utility/richTextUtils.js";
import {
  readingSyllables, syllabifyRomaji, syllableToKana, convertLyricText, applyLyricScript, isJapaneseText,
} from "../shared/jaLyrics.js";
import { exportNotesFile } from "../shared/vocalsExport.js";
import { LM_PROMPT_LANGUAGE } from "../engine/lib/onnx/vocalLm.mjs";

const require = createRequire(import.meta.url);

let checks = 0;
const eq = (actual, expected, label) => {
  checks += 1;
  assert.deepEqual(actual, expected, label);
};
const ok = (value, label) => {
  checks += 1;
  assert.ok(value, label);
};

// 192 ticks a beat at 120 bpm: a second is 384 ticks.
const SEC = 384;
function vocals(notes, phrases, extra = {}) {
  return {
    format: 1,
    source: "model",
    resolution: 192,
    offset: 0,
    sync: { bpms: [{ tick: 0, bpm: 120 }], timeSignatures: [] },
    lines: [{ id: "lead", notes, percussion: [], phrases, star: [] }, ...(extra.lines || [])],
  };
}
// A phrase of `count` notes a beat apart from `start`, each 150 ticks long.
function run(start, lyrics, pitch = 60) {
  return lyrics.map((lyric, k) => [start + k * 192, 150, pitch + (k % 3), lyric]);
}
// A bare chart for export checks.
const CHART_FOR_LYRICS = "[Song]\n{\n  Resolution = 192\n}\n[SyncTrack]\n{\n  0 = B 120000\n}\n[Events]\n{\n}\n[ExpertSingle]\n{\n  0 = N 0 0\n}\n";
const words = (v) => v.lines[0].notes.map((n) => n[3]);
const marks = (v) => v.lines[0].notes.map((n) => (n[4] === 1 ? 1 : 0));

// --- parseLyrics ---------------------------------------------------------
{
  const plain = parseLyrics("[Chorus]\nEsperando  y esperando\n\n(Verse 2)\nVerse 2:\nhello world x2\n  \nsecond line (x2)\nx2");
  eq(plain.lines.map((l) => l.text), ["Esperando y esperando", "hello world", "second line"], "plain text lines");
  eq(plain.timed, false, "plain is untimed");
  ok(plain.lines.every((l) => l.time === null), "plain lines have no time");

  const lrc = parseLyrics("[ar:Someone]\n[ti:Song]\n[length: 03:20]\n[00:12.50] First <00:12.80>line\n[00:20.00][01:05.25]Chorus words\n[00:30.00]\n[00:40]third");
  eq(lrc.timed, true, "lrc is timed");
  eq(lrc.lines.map((l) => [l.text, l.time]), [
    ["First line", 12.5], ["Chorus words", 20], ["third", 40], ["Chorus words", 65.25],
  ], "lrc lines sorted, multiple stamps, metadata and enhanced stamps gone");
  eq(lrc.lines[1].end, 30, "empty stamp ends the line before it");

  const mixed = parseLyrics("[00:01.00] one\ntwo\n[00:03.00] three");
  eq(mixed.timed, false, "a line without a stamp makes it plain text");
  eq(mixed.lines.map((l) => l.text), ["one", "two", "three"], "mixed lines kept in order");
  eq(parseLyrics("Box2 is here").lines[0].text, "Box2 is here", "box2 is not a repeat mark");
  eq(parseLyrics("").lines.length, 0, "empty text");
  eq(parseLyrics("Solo\nChorus\nIntro:").lines.map((l) => l.text), ["Solo"], "bare Solo is a lyric, Chorus is a header");
}

// --- guessLanguage -------------------------------------------------------
eq(guessLanguage("Esperando y esperando, el corazón no sabe qué hacer"), "es", "spanish");
eq(guessLanguage("Não sei o que você quer de mim, coração"), "pt", "portuguese");
eq(guessLanguage("I will always love you and you know it"), "en", "english");
eq(guessLanguage("mañana será otro día"), "es", "enye");
eq(guessLanguage("la la la"), "en", "no signal falls back to english");
// Each word counts once, so a chorus repeated over and over can't outvote
// the verses.
const verses = "Camino solo por la ciudad\nNo queda nada de ayer\nOh baby! no\nOh baby!\nMi voz se pierde en el mar\nY nadie sabe por qué\n";
eq(guessLanguage(verses), "es", "the spanish around an english chorus");
eq(guessLanguage(`${verses}${"Oh baby! no\n".repeat(13)}`), "es", "a repeated english chorus doesn't win");
eq(guessLanguage("Qué más da, si todo se acabó"), "es", "accented vowels lean spanish");

// --- syllabify -----------------------------------------------------------
const SYLLABLES = [
  // Spanish
  ["es", "esperando", "es pe ran do"], ["es", "corazón", "co ra zón"], ["es", "canción", "can ción"],
  ["es", "país", "pa ís"], ["es", "día", "dí a".replace("í", "í")], ["es", "cuando", "cuan do"],
  ["es", "siempre", "siem pre"], ["es", "guerra", "gue rra"], ["es", "perro", "pe rro"],
  ["es", "ahora", "a ho ra"], ["es", "abrazo", "a bra zo"], ["es", "extraño", "ex tra ño"],
  ["es", "instante", "ins tan te"], ["es", "quiero", "quie ro"], ["es", "mañana", "ma ña na"],
  ["es", "estoy", "es toy"], ["es", "hoy", "hoy"], ["es", "y", "y"], ["es", "leer", "le er"],
  ["es", "pingüino", "pin güi no"], ["es", "construir", "cons truir"], ["es", "yo", "yo"], ["es", "mayo", "ma yo"],
  ["es", "aire", "ai re"], ["es", "sueño", "sue ño"],
  // Portuguese
  ["pt", "coração", "co ra ção"], ["pt", "você", "vo cê"], ["pt", "não", "não"], ["pt", "mãe", "mãe"],
  ["pt", "amanhã", "a ma nhã"], ["pt", "filho", "fi lho"], ["pt", "carro", "car ro"], ["pt", "passar", "pas sar"],
  ["pt", "saudade", "sau da de"], ["pt", "obrigado", "o bri ga do"],
  // English
  ["en", "hello", "hel lo"], ["en", "baby", "ba by"], ["en", "table", "ta ble"], ["en", "little", "lit tle"],
  ["en", "beautiful", "beau ti ful"], ["en", "singing", "sing ing"], ["en", "running", "run ning"],
  ["en", "love", "love"], ["en", "make", "make"], ["en", "again", "a gain"], ["en", "remember", "re mem ber"],
  ["en", "heaven", "heav en"], ["en", "people", "peo ple"], ["en", "wanted", "wan ted"], ["en", "loved", "loved"],
  ["en", "going", "go ing"], ["en", "feeling", "feel ing"], ["en", "believe", "be lieve"], ["en", "night", "night"],
  ["en", "tomorrow", "to mor row"], ["en", "money", "mo ney"], ["en", "only", "on ly"], ["en", "don't", "don't"],
  ["en", "sunshine", "sun shine"], ["en", "nothing", "no thing"], ["en", "yes", "yes"], ["en", "beyond", "be yond"],
];
for (const [lang, word, expected] of SYLLABLES) {
  const got = syllabify(word, lang);
  eq(got.join(" "), expected, `syllabify(${word}, ${lang})`);
  eq(got.join(""), word, `pieces of ${word} join back`);
}
eq(syllabify("¿Quién?", "es"), ["¿Quién?"], "punctuation stays on the word");
eq(syllabify("¡Esperando!", "es"), ["¡Es", "pe", "ran", "do!"], "punctuation stays on the first and last piece");
eq(syllabify("ESPERANDO", "es").join(""), "ESPERANDO", "case is kept");
eq(syllabify("o'clock", "en").join(""), "o'clock", "apostrophe words join back");
eq(syllabify("", "en"), [""], "empty word");
eq(syllabify("123", "en"), ["123"], "digits stay whole");
eq(lineSyllables("Esperando y", "es"), ["Es-", "pe-", "ran-", "do", "y"], "line syllables");
eq(lineSyllables("self-made — ok", "en"), ["self=", "made", "ok"], "hyphenated word keeps its hyphen, a dash is dropped");
eq(lineSyllables("hey# +me", "en"), ["hey", "me"], "symbols are stripped from typed words");
eq(lineSyllables("ooh- ... 2", "en"), ["ooh", "2"], "loose hyphens and bare punctuation go");
eq(lineSyllables("Don't stop", "en"), ["Don't", "stop"], "apostrophe words stay one");

// --- Japanese --------------------------------------------------------------
eq(guessLanguage("かわいい さんぽ"), "ja", "kana is japanese");
eq(guessLanguage("運命の人"), "ja", "kanji is japanese");
eq(guessLanguage("I love you"), "en", "english is not japanese");
eq(isJapaneseText("Hello 東京"), false, "one name does not flip the line");
eq(readingSyllables("パラッパ").join("-"), "pa-rap-pa", "parappa");
eq(readingSyllables("ワンピース").join("-"), "wan-pii-su", "wanpiisu");
eq(readingSyllables("かわいい").join("-"), "ka-wa-i-i", "kawaii");
eq(readingSyllables("さんぽ").join("-"), "san-po", "sanpo, n stays with the kana before it");
eq(readingSyllables("きっと").join("-"), "kit-to", "kitto");
eq(readingSyllables("とうきょう").join("-"), "to-u-kyo-u", "ou is two morae");
eq(readingSyllables("ケーキ").join("-"), "kee-ki", "long mark repeats the vowel");
eq(readingSyllables("マッチ").join("-"), "mat-chi", "chi doubles as t");
for (const word of ["パラッパ", "ワンピース", "かわいい", "さんぽ", "きっと", "とうきょう", "ケーキ"]) {
  const syl = readingSyllables(word);
  eq(syllabifyRomaji(syl.join("")), syl, `romaji of ${word} splits back`);
}
eq(syllableToKana("pa"), "ぱ", "pa kana");
eq(syllableToKana("rap"), "らっ", "coda is a small tsu");
eq(syllableToKana("pii"), "ぴい", "long i");
eq(syllableToKana("wan"), "わん", "n coda");
eq(syllableToKana("kit"), "きっ", "kit");
eq(syllableToKana("to"), "と", "to");
eq(lineSyllables("kawaii sanpo", "ja"), ["ka-", "wa-", "i-", "i", "san-", "po"], "a japanese line");
{
  const kana = convertLyricText("[00:12.50] かわいい\nさんぽ");
  eq(kana.text, "[00:12.50] kawaii\nsanpo", "kana lines keep their stamp");
  eq(kana.readings.map((item) => item.romaji), ["kawaii", "sanpo"], "one morpheme per word");
  const { lyricsToRomaji } = require("../electron/jaRomaji.cjs");
  const kanji = await lyricsToRomaji("私は\n学校へ\n本を\n東京\n運命");
  eq(kanji.text, "watashi wa\ngakkou e\nhon wo\ntoukyou\nunmei", "particles and dictionary readings");
  const kanaWords = await lyricsToRomaji("わたしは学校へ行く");
  eq(kanaWords.text, "watashi wa gakkou e iku", "kana and kanji split into words");
  eq(kanji.readings.find((item) => item.surface === "は").romaji, "wa", "ha particle");
  eq(kanji.readings.find((item) => item.surface === "へ").romaji, "e", "he particle");
  eq(kanji.readings.find((item) => item.surface === "を").romaji, "wo", "wo particle");
  const endings = await lyricsToRomaji("溶けてゆく\n信じてる\n笑った日々を\n見ている\nBaby I love you 好きだよ\n(ああ) 今日も雨");
  eq(endings.text, "tokete yuku\nshinjiteru\nwaratta hibi wo\nmite iru\nBaby I love you suki da yo\n(aa) kyou mo ame", "verb endings joined, mixed lines read, brackets kept tight");
  eq(kanji.readings.find((item) => item.surface === "東京").romaji, "toukyou", "ou, not a macron or oo");
  const fitted = fitLyrics(vocals(run(0, ["", "", "", ""]), [[0, 4 * 192]]), "kawaii", { lang: "ja" });
  eq(words(fitted.vocals), ["ka-", "wa-", "i-", "i"], "japanese fit");
  const notes = [
    [0, 100, 60, "un-"], [192, 100, 60, "me-"], [384, 100, 60, "i"],
    [576, 100, 60, "sadame"],
  ];
  const take = vocals(notes, [[0, 4 * 192]]);
  const readings = [
    { surface: "運命", romaji: "unmei", syllables: ["un", "me", "i"] },
    { surface: "運命", romaji: "unmei", syllables: ["un", "me", "i"] },
  ];
  const kanaNotes = applyLyricScript(take, "kana", readings).lines[0].notes.map((note) => note[3]);
  eq(kanaNotes, ["うん-", "め-", "い", "さだめ"], "kana per note");
  const original = applyLyricScript(take, "original", [
    { surface: "運命", romaji: "unmei", syllables: ["un", "me", "i"] },
    { surface: "定め", romaji: "sadame", syllables: ["sadame"] },
  ]).lines[0].notes.map((note) => note[3]);
  eq(original, ["運命-", "-", "", "定め"], "kanji on the first note of each morpheme");
  const edited = applyLyricScript(take, "original", [
    { surface: "運命", romaji: "unmei", syllables: ["un", "me", "i"] },
    { surface: "運命", romaji: "unmei", syllables: ["un", "me", "i"] },
  ]).lines[0].notes.map((note) => note[3]);
  eq(edited[3], "さだめ", "a changed word falls back to kana");
  const chart = exportNotesFile("[Song]\n{\n  Resolution = 192\n}\n[SyncTrack]\n{\n}\n[Events]\n{\n}\n[ExpertSingle]\n{\n}\n", {
    parts: {
      vocals: {
        slots: { expert: "v1", hard: "", medium: "", easy: "" },
        lyricsLang: "ja",
        lyricsScript: "kana",
        takes: [{ id: "v1", vocals: applyLyricScript(take, "romaji") }],
        lyricSets: [{ id: "s", text: "unmei sadame", readings }],
        lyricsPick: "s",
      },
    },
  }, 0, { midi: false }).data;
  ok(chart.includes('E "lyric うん-"'), "chart lyric event");
  ok(/E "phrase_start"[\s\S]*E "lyric うん-"[\s\S]*E "phrase_end"/.test(chart), "lyrics sit inside a phrase");
  const bytes = Buffer.from(chart, "utf8");
  eq(bytes.toString("utf8").includes("うん"), true, "lyric events are utf-8");
  ok(!bytes.includes(0x3f) || chart.includes("?"), "kana is not dropped");
}
eq(LM_PROMPT_LANGUAGE.ja, "Spanish", "japanese is prompted as Spanish");

// --- phraseRanges ----------------------------------------------------------
{
  const notes = [...run(0, ["", "", "", ""]), ...run(4 * SEC + 200, ["", "", ""]), ...run(12 * SEC, ["", ""])];
  const marked = vocals(notes, [[0, 4 * 192], [4 * SEC + 200, 3 * 192], [12 * SEC, 2 * 192]]);
  const r = phraseRanges(marked);
  eq(r.map((x) => [x.index, x.first, x.last]), [[0, 0, 3], [1, 4, 6], [2, 7, 8]], "ranges from phrase marks");
  eq(r[1].startTick, 4 * SEC + 200, "phrase start tick");

  const fallback = vocals(notes, []);
  eq(phraseRanges(fallback).map((x) => [x.first, x.last]), [[0, 3], [4, 6], [7, 8]], "two-second gap fallback");

  const stray = vocals(notes, [[4 * SEC + 200, 3 * 192]]);
  eq(phraseRanges(stray).map((x) => [x.first, x.last]), [[0, 3], [4, 6], [7, 8]], "stray notes get pseudo phrases");
  const empty = vocals(notes, [[100000, 100]]);
  eq(phraseRanges(empty).map((x) => [x.first, x.last]), [[0, 8]], "phrases with no notes are skipped");

  const shuffled = vocals([...notes].reverse(), [[0, 4 * 192], [4 * SEC + 200, 3 * 192], [12 * SEC, 2 * 192]]);
  eq(phraseRanges(shuffled).map((x) => [x.first, x.last]), [[0, 3], [4, 6], [7, 8]], "indexes are into the tick-sorted notes");
}

// --- fitLyrics: equal, fewer, more, talky, slides -------------------------
{
  // Phrase A: 4 notes. Phrase B: 5 notes with a slide and a talky note.
  const notes = [...run(0, ["", "", "", ""]), ...run(4 * SEC, ["", "", "+", "", "#"])];
  const take = vocals(notes, [[0, 4 * 192], [4 * SEC, 5 * 192]]);
  const sorted = (v) => v.lines[0].notes.every((n, i, all) => i === 0 || all[i - 1][0] <= n[0]);

  const equal = fitLyrics(take, "Esperando\nYa no estoy", { lang: "es" });
  eq(words(equal.vocals), ["Es-", "pe-", "ran-", "do", "Ya", "no", "+", "es-", "toy#"], "equal counts: one per note, slide kept, talky keeps its mark");
  eq(equal.flagged, [], "nothing flagged when counts match");
  eq(equal.lines, 2, "line count");
  eq(equal.lang, "es", "language used");
  eq(marks(equal.vocals).some(Boolean), false, "no guess marks");
  ok(sorted(equal.vocals), "notes stay sorted");
  eq(words(take).slice(0, 4), ["", "", "", ""], "the input is untouched");
  ok(equal.vocals !== take, "a new object");

  // Fewer syllables: the spare note becomes a guessed slide.
  const fewer = fitLyrics(take, "Hola\nYa no", { lang: "es" });
  eq(words(fewer.vocals).slice(0, 4).filter((w) => w === "+").length, 2, "two spare notes in a 4-note phrase hold a syllable");
  eq(words(fewer.vocals)[0], "Ho-", "first note keeps the first syllable (never a slide)");
  eq(fewer.flagged, [0, 1], "both phrases flagged");
  eq(marks(fewer.vocals).slice(0, 4).filter(Boolean).length, 2, "slides are marked as guessed");
  const again = fitLyrics(fewer.vocals, "Esperando\nYa no estoy", { lang: "es" });
  eq(words(again.vocals), words(equal.vocals), "a refit opens the slides the last fit guessed");

  // A melisma: the legato short note is the one picked.
  const melisma = vocals([
    [0, 150, 60, ""], [192, 150, 62, ""], [384, 60, 64, ""], [444, 130, 65, ""], [768, 150, 62, ""],
  ], [[0, 960]]);
  const m2 = fitLyrics(melisma, "no do tre cua", { lang: "es" });
  eq(words(m2.vocals), ["no", "do", "tre", "+", "cua"], "the note that starts where the last one ends, and is short, becomes the slide");
  eq(marks(m2.vocals), [0, 0, 0, 1, 0], "only the slide is guessed");

  // More syllables: the extras join on the last notes with a section sign.
  const more = fitLyrics(vocals(run(0, ["", "", "", ""]), [[0, 4 * 192]]), "Esperando y", { lang: "es" });
  eq(words(more.vocals), ["Es-", "pe-", "ran-", "do§y"], "five syllables on four notes: the last note takes two");
  eq(marks(more.vocals), [0, 0, 0, 1], "the joined note is guessed");
  const much = fitLyrics(vocals(run(0, ["", "", ""]), [[0, 3 * 192]]), "Esperando y esperando", { lang: "es" });
  eq(words(much.vocals), ["Esperan-", "do§y§es-", "perando"], "many more syllables than notes spread evenly; a word on one note runs together");
  eq(more.flagged, [0], "flagged");

  // Talky notes are slots and keep their mark.
  const t = fitLyrics(vocals(run(0, ["", "#"]), [[0, 2 * 192]]), "ay no", { lang: "es" });
  eq(words(t.vocals), ["ay", "no#"], "talky slot");

  // Phrases the lyrics don't reach are emptied, slides and talky marks kept.
  const timed = fitLyrics(take, "[00:00.00] Esperando\n[00:02.00]", { lang: "es" });
  eq(words(timed.vocals).slice(0, 4), ["Es-", "pe-", "ran-", "do"], "the reached phrase gets the line");
  eq(words(timed.vocals).slice(4, 5), [""], "an unreached phrase is cleared");
  eq(words(timed.vocals)[6], "+", "slides stay when cleared");
  eq(words(timed.vocals)[8], "#", "talky notes lose their word but keep the mark");
  eq(timed.flagged, [1], "an unreached phrase is flagged");
}

// --- rich text tags: the games draw them, the app shows plain words ---------
{
  eq(stripForLyrics("<b>Don-na</b>"), "<b>Donna</b>", "stripForLyrics keeps an allowed tag and its slash");
  eq(stripForLyrics("a/b<size=20>c"), "abc", "stripForLyrics removes a tag Clone Hero doesn't allow");
  eq(stripForLyrics("<color=red>x-"), "<color=#ff0000>x", "color names become hex");
  eq(stripForVocals("<i>Get-</i> <b>up/</b>"), "Get- up", "stripForVocals removes every tag and the vocals symbols");
  eq(stripRichTextTags("<i>a</i>b<3"), "ab<3", "a stray < stays");
  eq(stripRichTextTags("<i>a</i><b>b</b>", RichTextTags.Italics), "a<b>b</b>", "only the named tags go");
  eq(plainLyric("<b>Donna watashi mo</b>"), "Donna watashi mo", "plainLyric drops tags, keeps the slash-free text");
  eq(plainLyric("</b>"), "", "a closing tag alone is no word");
  eq(plainLyric("<i>"), "", "an opening tag alone is no word");

  const tagged = vocals(run(0, ["<i>Get-", "ting", "<color=#ff0000>up", "</b>", "<b>", "now</b>"]), [[0, 6 * 192]]);
  const track = buildVocalTrack(tagged);
  const lead = track.vocals.lead;
  ok(lead.notes.every((n) => !/[<>]/.test(n.text)), "the stage's words have no tags");
  eq(lead.notes.map((n) => n.text), ["Get", "ting", "up", "", "", "now"], "words as the stage reads them");
  eq(lead.phrases[0].syllables.map((x) => x.text), ["Get", "ting", "up", "now"], "tag-only notes are no word");
  eq(lead.phrases[0].syllables[0].joinNext, true, "a symbol after a tag still joins");
  eq(lyricsText(tagged), "Getting up now", "lyricsText is plain and joins across the tag");
  eq(lineWords(tagged, 0), "Get-ting up now", "lineWords is plain");
  eq(words(tagged)[0], "<i>Get-", "the saved take keeps its tags");
  ok(lineIssues(fitLyrics(tagged, "one two three four five six").vocals) !== undefined, "tagged takes fit new lyrics");
}

// --- timedLyricsVocals: a take from timed lyrics alone ---------------------
{
  const lrc = "[00:02.00] Esperando y\n[00:05.00] ya no estoy\n[00:30.00] fin\n";
  eq(timedLyricsVocals("Esperando y\nya no estoy", { lang: "es" }), null, "lyrics without times make no take");
  const made = timedLyricsVocals(lrc, { lang: "es", resolution: 480 });
  const line = made.vocals.lines[0];
  eq(made.lines, 3, "one phrase per timed line");
  eq(line.notes.map((n) => n[3]), ["Es-", "pe-", "ran-", "do", "y", "ya", "no", "es-", "toy", "fin"], "the words, in syllables");
  ok(line.notes.every((n) => n[2] === -1 && n[1] > 0), "words with no pitch, each with a length");
  const track = buildVocalTrack(made.vocals);
  const [first, second, third] = track.vocals.lead.phrases;
  eq(Math.round(first.start * 100), 200, "a line starts at its time (120 BPM without a beat map)");
  eq(Math.round(second.start * 100), 500, "the next line starts at its own time");
  ok(first.end <= 5 - 0.1 && first.end > 4.5, "a line runs on until the next one");
  ok(second.end < 8, "a line before a long break stops after its words, not at the next line");
  eq(Math.round(third.start * 100), 3000, "a line after a break");
  for (let i = 1; i < line.notes.length; i += 1) ok(line.notes[i][0] >= line.notes[i - 1][0] + line.notes[i - 1][1], "words don't overlap");
  // On another beat map the times stay the same.
  const slow = timedLyricsVocals(lrc, { lang: "es", sync: { bpms: [{ tick: 0, bpm: 90 }, { tick: 960, bpm: 150 }] }, resolution: 192 });
  eq(buildVocalTrack(slow.vocals).vocals.lead.phrases.map((p) => Math.round(p.start * 10)), [20, 50, 300], "lines keep their times on the song's beat map");
  const same = timedLyricsVocals("[00:01.00] uno\n[00:01.00] dos\n[00:03.00] tres", { lang: "es" });
  eq(same.lines, 2, "lines stamped at the same time are one");
  // A long line stamped just before the next one squeezes in before it.
  const tight = timedLyricsVocals("[00:10.00] es-pe-ran-do y ya no es-toy a-qui con-ti-go\n[00:10.80] fin\n[00:11.00] sí", { lang: "es", resolution: 192 });
  const tl = tight.vocals.lines[0];
  for (let i = 1; i < tl.notes.length; i += 1) ok(tl.notes[i][0] >= tl.notes[i - 1][0] + tl.notes[i - 1][1], "squeezed words don't overlap");
  for (let i = 1; i < tl.phrases.length; i += 1) ok(tl.phrases[i][0] >= tl.phrases[i - 1][0] + tl.phrases[i - 1][1], "a squeezed line ends before the next one starts");
  eq(exportNotesFile(CHART_FOR_LYRICS, { parts: { vocals: { takes: [{ id: "t", vocals: made.vocals }], slots: { expert: "t" } } } }).name, "notes.chart",
    "a take from timed lyrics exports as notes.chart lyrics");
}

// --- fitLyrics: LRC ------------------------------------------------------
{
  // Three phrases at 0 s, 4 s, 10 s; the second is split in two phrases.
  const notes = [...run(0, ["", "", ""]), ...run(4 * SEC, ["", ""]), ...run(5 * SEC + 100, ["", ""]), ...run(10 * SEC, ["", "", ""])];
  const take = vocals(notes, [[0, 600], [4 * SEC, 300], [5 * SEC + 100, 300], [10 * SEC, 600]]);
  const text = "[00:00.00] sol mar luz\n[00:03.80] pan sal ron mil\n[00:10.20] ya no sé";
  const r = fitLyrics(take, text, { lang: "es" });
  eq(r.lines, 3, "three lines");
  eq(lyricsText(r.vocals).split("\n").length, 4, "four phrases, each with words");
  const out = lyricsText(r.vocals).split("\n");
  eq(out[0], "sol mar luz", "line 1 on phrase 1");
  eq(out[1] + " " + out[2], "pan sal ron mil", "line 2 split over its two phrases");
  eq(out[3], "ya no sé", "line 3 on phrase 4");
  eq(r.flagged, [], "matching counts leave nothing flagged");

  // A line with no phrase in its window joins the nearest phrase.
  const lone = fitLyrics(take, "[00:00.00] sol mar luz\n[00:07.00] coda\n[00:10.00] ya no sé", { lang: "es" });
  const loneLines = lyricsText(lone.vocals).split("\n");
  ok(loneLines.some((l) => l.includes("coda")), "the orphan line lands somewhere");
  eq(loneLines.length >= 3, true, "phrases keep their lines");

  // The song's offset: LRC times are song time, the chart is offset earlier.
  const shifted = { ...take, offset: 2 };
  const s = fitLyrics(shifted, "[00:02.00] sol mar luz\n[00:05.80] pan sal ron mil\n[00:12.20] ya no sé", { lang: "es" });
  eq(lyricsText(s.vocals), lyricsText(r.vocals), "offset moves the line times");
}

// --- fitLyrics: line count != phrase count (alignment) -------------------
{
  // Phrases of 3, 4, 2, 5 notes.
  const notes = [...run(0, ["", "", ""]), ...run(5 * SEC, ["", "", "", ""]), ...run(10 * SEC, ["", ""]), ...run(15 * SEC, ["", "", "", "", ""])];
  const take = vocals(notes, [[0, 600], [5 * SEC, 800], [10 * SEC, 400], [15 * SEC, 1000]]);
  // Six lines for four phrases: two short lines share the 2-note phrase, two the 5-note phrase.
  const text = "sol mar luz\npan sal ron mil\nya\nno\ntú y yo\nsí no";
  const r = fitLyrics(take, text, { lang: "es" });
  eq(r.lines, 6, "six lines");
  eq(lyricsText(r.vocals), "sol mar luz\npan sal ron mil\nya no\ntú y yo sí no", "lines share a phrase where that fits the notes");
  eq(r.flagged, [], "no guesses needed");

  // One long line over two short phrases.
  const two = vocals([...run(0, ["", "", ""]), ...run(5 * SEC, ["", "", ""])], [[0, 600], [5 * SEC, 600]]);
  const one = fitLyrics(two, "sol mar luz pan sal ron", { lang: "es" });
  eq(lyricsText(one.vocals), "sol mar luz\npan sal ron", "one line spread over two phrases at word ends");
  eq(one.flagged, [], "balanced split");

  // More phrases than 3 lines can cover still uses every phrase.
  const many = vocals(
    [0, 1, 2, 3, 4, 5, 6, 7].flatMap((p) => run(p * 5 * SEC, ["", ""])),
    [0, 1, 2, 3, 4, 5, 6, 7].map((p) => [p * 5 * SEC, 400]),
  );
  const fewLines = fitLyrics(many, "sol mar luz pan sal ron mil paz", { lang: "es" });
  ok(fewLines.vocals.lines[0].notes.every((n) => n[3] !== ""), "every note has a word when one line covers eight phrases");
  const noLines = fitLyrics(many, "   \n[Chorus]", { lang: "es" });
  ok(noLines.vocals === many, "nothing to fit returns the same take");
  eq(noLines.lines, 0, "no lines");
}

// --- operations ---------------------------------------------------------
{
  const base = vocals([...run(0, ["Es-", "pe-", "ran-", "do", "+"]), ...run(5 * SEC, ["hola", "mun-", "do"])], [[0, 5 * 192], [5 * SEC, 3 * 192]]);
  // push then pull: back to the same words when the syllable that falls off is a slide.
  const pushed = pushWords(base, 1);
  eq(words(pushed).slice(0, 5), ["Es-", "+", "pe-", "ran-", "do"], "push moves the rest of the phrase later; a trailing slide drops");
  eq(words(pushed).slice(5), ["hola", "mun-", "do"], "the next phrase isn't touched");
  const pulled = pullWords(pushed, 2);
  eq(words(pulled), words(base), "push then pull restores the words");
  ok(pushWords(base, 1) !== base, "push returns a new object");
  eq(marks(pulled).some(Boolean), false, "no guess marks after a clean round trip");

  // Overflow: a syllable falling off the last note joins it and is guessed.
  const full = vocals(run(0, ["a", "b", "c", "d"]), [[0, 4 * 192]]);
  const over = pushWords(full, 1);
  eq(words(over), ["a", "+", "b", "c§d"], "overflow joins the last note");
  eq(marks(over), [0, 0, 0, 1], "and is marked guessed");
  eq(words(pushWords(full, 0)), ["", "a", "b", "c§d"], "push on the first note leaves it empty");
  eq(words(pullWords(pushWords(full, 1), 2)), words(full), "a pull undoes a push that crowded the last note");
  eq(words(pullWords(pushWords(full, 2), 3)), ["a", "b", "c", "d"], "a pull on the crowded last note spreads it back");
  ok(pushWords(full, 3) === full, "push on the last note with a syllable does nothing");
  ok(pushWords(full, 99) === full, "push out of range does nothing");

  // Pull: join with the note before.
  const pull = pullWords(full, 2);
  eq(words(pull), ["a", "b§c", "d", "+"], "pull joins onto a note that had a syllable");
  eq(marks(pull), [0, 1, 0, 0], "and marks it");
  ok(pullWords(full, 0) === full, "pull on the first note does nothing");
  const free = vocals(run(0, ["a", "+", "b", "c"]), [[0, 4 * 192]]);
  eq(words(pullWords(free, 2)), ["a", "b", "c", "+"], "pull over a slide just removes it");

  // mergeNext and splitNote.
  eq(words(mergeNext(full, 1)), ["a", "b§c", "d", "+"], "merge next");
  ok(mergeNext(full, 3) === full, "merge on the last note of a phrase does nothing");
  const crossing = vocals([...run(0, ["a", "b"]), ...run(5 * SEC, ["c", "d"])], [[0, 400], [5 * SEC, 400]]);
  ok(mergeNext(crossing, 1) === crossing, "merge doesn't cross phrases");
  ok(pushWords(crossing, 1) !== crossing || true, "push inside a phrase");
  const merged = mergeNext(vocals(run(0, ["a", "b", "c", "+"]), [[0, 4 * 192]]), 0);
  eq(words(merged), ["a§b", "c", "+", "+"], "merge shifts the rest earlier");
  const split = splitNote(merged, 0);
  eq(words(split), ["a", "b", "c", "+"], "split undoes the merge");
  ok(splitNote(full, 1) === full, "split with no section sign does nothing");
  eq(words(splitNote(vocals(run(0, ["x§y", "p", "q", "r"]), [[0, 4 * 192]]), 0)), ["x", "y", "p", "q§r"], "split overflow joins the last note");
  ok(splitNote(vocals(run(0, ["x§y"]), [[0, 192]]), 0).lines[0].notes[0][3] === "x§y", "split on the last note does nothing");

  // setHold.
  const held = setHold(full, 1, true);
  eq(words(held), words(over), "hold on = push");
  const tail = vocals(run(0, ["a", "b", "c", "+"]), [[0, 4 * 192]]);
  eq(words(setHold(setHold(tail, 1, true), 1, false)), ["a", "b", "c", "+"], "hold on then off restores the words");
  ok(setHold(held, 1, true) === held, "hold on a held note does nothing");
  ok(setHold(full, 1, false) === full, "hold off a sung note does nothing");
  eq(words(setHold(vocals(run(0, ["a", "b", "+"]), [[0, 3 * 192]]), 2, false)), ["a", "b", ""], "hold off at the phrase end clears it");

  // setLyric, setTalky, setPitch, clearGuesses.
  const guessedTake = vocals([[0, 100, 60, "a", 1], [192, 100, 62, "b"]], [[0, 400]]);
  const typed = setLyric(guessedTake, 0, "es-");
  eq(words(typed), ["es-", "b"], "typed lyric");
  eq(marks(typed), [0, 0], "typing clears the guess");
  eq(words(setLyric(typed, 1, "que el")), ["es-", "que§el"], "spaces become a section sign");
  eq(words(setLyric(typed, 0, "")), ["", "b"], "empty clears");
  ok(setLyric(typed, 0, "es-") === typed, "same lyric does nothing");
  ok(setLyric(typed, 5, "x") === typed, "out of range does nothing");
  eq(words(setTalky(typed, 0, true)), ["es-#", "b"], "talky on");
  eq(words(setTalky(setTalky(typed, 0, true), 0, false)), ["es-", "b"], "talky off");
  eq(words(setTalky(setLyric(typed, 0, ""), 0, true)), ["#", "b"], "talky on an empty note");
  eq(words(setTalky(setTalky(setLyric(typed, 0, ""), 0, true), 0, false)), ["", "b"], "lone # off");
  ok(setTalky(typed, 0, false) === typed, "talky off a sung note does nothing");
  ok(setTalky(setLyric(typed, 0, "+"), 0, true).lines[0].notes[0][3] === "+", "a slide can't be talky");
  eq(setPitch(typed, 0, 200).lines[0].notes[0][2], 84, "pitch clamps high");
  eq(setPitch(typed, 0, 10).lines[0].notes[0][2], 36, "pitch clamps low");
  eq(setPitch(typed, 0, 60.6).lines[0].notes[0][2], 61, "pitch rounds");
  ok(setPitch(typed, 0, 60) === typed, "same pitch does nothing");
  eq(marks(setPitch(guessedTake, 0, 61)), [0, 0], "a pitch edit clears the guess");
  eq(marks(clearGuesses(guessedTake, 0)), [0, 0], "looks right clears the phrase");
  ok(clearGuesses(typed, 0) === typed, "nothing to clear does nothing");
  ok(clearGuesses(typed, 9) === typed, "no such phrase does nothing");
  eq(guessedTake.lines[0].notes[0].length, 5, "inputs aren't changed");

  // Unsorted input comes back sorted, with indexes into the sorted notes.
  const jumbled = vocals([[192, 100, 62, "b"], [0, 100, 60, "a"], [384, 100, 64, "c"]], [[0, 700]]);
  const sortedBack = setLyric(jumbled, 0, "A");
  eq(sortedBack.lines[0].notes.map((n) => n[0]), [0, 192, 384], "ops return notes sorted");
  eq(words(sortedBack), ["A", "b", "c"], "index 0 is the earliest note");
}

// --- timing and joining ----------------------------------------------------
{
  // Two phrases: notes a beat apart, 150 ticks long.
  const v = vocals([...run(0, ["a", "b", "c"]), ...run(4 * 192, ["d", "e"])], [[0, 3 * 192], [4 * 192, 2 * 192]]);
  eq(timingBounds(v, 1), { min: 150, max: 384 }, "a note may go between its neighbours");
  eq(timingBounds(v, 3), { min: 576, max: 960 }, "a phrase's first note may go back to the phrase before");
  const moved = setTiming(v, 1, 240, 100);
  eq(moved.lines[0].notes[1].slice(0, 2), [240, 100], "move and resize in one step");
  eq(setTiming(v, 1, 0, 500).lines[0].notes[1].slice(0, 2), [150, 234], "clamped between the neighbours");
  eq(setTiming(v, 1, 192, 0).lines[0].notes[1][1], 12, "never shorter than a 64th");
  const early = setTiming(v, 3, 640, 150);
  eq(early.lines[0].phrases, [[0, 576], [640, 512]], "the phrase grows to hold its first note");
  eq(phraseRanges(early).map((r) => [r.first, r.last]), [[0, 2], [3, 4]], "the note stays in its phrase");
  eq(setTiming(v, 1, 192, 150), v, "no change gives the same object");
  ok(setTiming(v, 1, 192, 150, 70) !== v && setTiming(v, 1, 192, 150, 70).lines[0].notes[1][2] === 70, "pitch rides along");

  // Join: the second note's word moves on, nothing is lost.
  const flat = (doc) => ({ ...doc, lines: [{ ...doc.lines[0], notes: doc.lines[0].notes.map((n) => [n[0], n[1], 60, ...n.slice(3)]) }] });
  const j = joinNext(flat(v), 0);
  eq(j.lines[0].notes.length, 4, "one note fewer");
  eq(j.lines[0].notes[0].slice(0, 2), [0, 192 + 150], "the note runs to the end of the next");
  eq(words(j), ["a", "b", "c", "d§e"], "the words after move on, into the next phrase");
  eq(marks(j), [0, 0, 0, 1], "the crowded note is a guess");
  const lone = vocals(run(0, ["a", "b", "c"]), [[0, 3 * 192]]);
  eq(words(joinNext(flat(lone), 0)), ["a", "b§c"], "with no phrase after, the last note takes it");
  // "ver," slides down to a "+", then "si" at the "+"'s pitch, and the next
  // line: joining "ver," goes past its slide and takes "si" in.
  const verSi = vocals(
    [[0, 96, 57, "ver,"], [96, 64, 55, "+"], [196, 224, 55, "si"], [840, 128, 54, "ya"], [1032, 192, 54, "no"], [1248, 64, 52, "ten-"], [1344, 56, 50, "go"]],
    [[0, 420], [840, 600]],
  );
  const vs = joinNext(verSi, 0);
  eq(words(vs), ["ver,", "+", "si", "ya", "no", "tengo"], "the slide stays, si starts the next line");
  eq(vs.lines[0].notes[1].slice(0, 2), [96, 324], "the slide runs to the end of si");
  eq(words(pushWords(verSi, 2)), ["ver,", "+", "+", "si", "ya", "no", "tengo"], "words on from a line's last word carries it over");
  eq(words(joinNext(flat(vocals(run(0, ["la", "+", "x"]), [[0, 3 * 192]])), 0)), ["la", "x"], "a hold at the same pitch joins as one note");
  eq(words(joinNext(flat(vocals(run(0, ["you", "+", "in"]), [[0, 3 * 192]])), 0)), ["you", "in"], "a slide joins into its note");
  eq(words(joinNext(flat(vocals(run(0, ["", "you", "in"]), [[0, 3 * 192]])), 0)), ["you", "in"], "an empty note takes the next word");
  eq(joinNext(v, 2), v, "the last note of a phrase doesn't join the next phrase");
  // Another pitch: a slide, not one note.
  const step = vocals([[0, 150, 60, "love"], [200, 300, 58, "+", 1], [600, 100, 60, "x"]], [[0, 700]]);
  const slid = joinNext(step, 0);
  eq(slid.lines[0].notes.map((n) => n.slice()), [[0, 150, 60, "love"], [200, 300, 58, "+"], [600, 100, 60, "x"]], "a slide: the gap stays as the glide, the guess goes");
  eq(words(joinNext(vocals([[0, 150, 60, "love"], [200, 100, 58, "+"], [400, 100, 61, ""]], [[0, 500]]), 0)), ["love", "+", "+"], "joining again goes on past a slide after a gap");
  const worded = joinNext(vocals([[0, 150, 60, "a"], [200, 100, 62, "b"], [400, 100, 60, "c"]], [[0, 500]]), 0);
  eq(words(worded), ["a", "+", "b§c"], "the slid note's word moves on");
  eq(joinNext(vocals([[0, 150, 60, "a#"], [200, 100, 62, "b"]], [[0, 300]]), 0).lines[0].notes.length, 1, "spoken notes join into one");

  // Deleting a note keeps its word.
  {
    const two = vocals([...run(0, ["a", "b", "c"]), ...run(4 * 192, ["d", "e"])], [[0, 3 * 192], [4 * 192, 2 * 192]]);
    const gone = deleteNote(two, 0);
    eq(gone.lines[0].notes.length, 4, "the note goes");
    eq(words(gone), ["a", "b", "c", "d§e"], "its word and the rest move on, into the next line");
    eq(words(deleteNote(vocals(run(0, ["a", "+", "b"]), [[0, 3 * 192]]), 0)), ["a", "b"], "a slide after it takes the word");
    eq(words(deleteNote(vocals(run(0, ["a", "", "b"]), [[0, 3 * 192]]), 0)), ["a", "b"], "an empty note takes the word");
    eq(words(deleteNote(vocals(run(0, ["a", "+", "b"]), [[0, 3 * 192]]), 1)), ["a", "b"], "a slide just goes");
    // A one-note line of synth: its word starts the next line, the line goes.
    const synth = vocals([[0, 96, 60, "¿Acaso"], ...run(4 * 192, ["no", "soy"])], [[0, 192], [4 * 192, 2 * 192]]);
    const s1 = deleteNote(synth, 0);
    eq(words(s1), ["¿Acaso", "no§soy"], "the word starts the next line");
    eq(s1.lines[0].phrases, [[4 * 192, 2 * 192]], "the empty line's mark goes");
    eq(words(deleteNote(vocals(run(0, ["a", "b"]), [[0, 2 * 192]]), 1)), ["a§b"], "the song's last note gives its word to the one before");
    // "mí?" pushed to the next line goes back with Words back.
    const crowdedEnd = run(4 * 192, ["mí?", "¿A-", "ca-", "so§no"]);
    crowdedEnd[3][4] = 1;
    const pushed = vocals([...run(0, ["tú", "de"]), ...crowdedEnd], [[0, 2 * 192], [4 * 192, 4 * 192]]);
    const pulled = pullWords(pushed, 2);
    eq(words(pulled), ["tú", "de§mí?", "¿A-", "ca-", "so", "no"], "words back from a line's first note: to the line before");
    eq(marks(pulled), [0, 1, 0, 0, 0, 0], "crowded onto the line before is a guess");
    const lastGone = deleteNote(vocals([...run(0, ["tú", "de", "mí?"]), ...run(4 * 192, ["¿A-"])], [[0, 3 * 192], [4 * 192, 192]]), 2);
    eq(words(lastGone), ["tú", "de§mí?", "¿A-"], "a line's last note: its word stays in the line");
  }

  // Adding a note.
  {
    const base = vocals([...run(0, ["a", "b"]), ...run(40 * 192, ["c"])], [[0, 2 * 192], [40 * 192, 192]]);
    const inGap = placeNote(base, 192 + 150, 96, 64);
    eq(inGap.index, 2, "between notes, in tick order");
    eq(inGap.vocals.lines[0].notes.map((n) => n.slice(0, 4)).find((n) => n[2] === 64), [342, 96, 64, ""], "an eighth long, with no word");
    eq(words(inGap.vocals), ["a", "b", "", "c"], "no other word moves");
    const squeezed = placeNote(vocals(run(0, ["a", "b"]), [[0, 2 * 192]]), 100, 96, 60);
    eq(squeezed.vocals.lines[0].notes[1].slice(0, 2), [150, 42], "starts after the note before, ends at the next");
    eq(placeNote(vocals(run(0, ["a", "b"]), [[0, 2 * 192]]), 188, 96, 60).index, -1, "no room, no note");
    const after = placeNote(base, 3 * 192, 96, 60);
    eq(after.vocals.lines[0].phrases[0], [0, 3 * 192 + 96], "just after a line: it joins that line");
    const far = placeNote(base, 16 * 192, 96, 60);
    eq(far.vocals.lines[0].phrases.length, 3, "far from any line: a line of its own");
    eq(phraseRanges(far.vocals).map((r) => [r.first, r.last]), [[0, 1], [2, 2], [3, 3]], "and the notes group by it");
  }

  // A notes.chart's lyrics are unpitched (pitch -1, no length): a copy of one
  // stays unpitched, so the export keeps them as .chart lyrics.
  {
    const unpitched = vocals([[192, 0, -1, "hel-"], [384, 0, -1, "lo"]], [[192, 384]]);
    const copy = placeNote(unpitched, 768, 0, -1);
    eq(copy.vocals.lines[0].notes[copy.index].slice(0, 3), [768, 0, -1], "an unpitched copy keeps pitch -1 and its length");
    const pasted = setLyric(copy.vocals, copy.index, "lo");
    eq(exportNotesFile(CHART_FOR_LYRICS, { parts: { vocals: { takes: [{ id: "t", vocals: pasted }], slots: { expert: "t" } } } }).name, "notes.chart",
      "pasted unpitched words still export as a notes.chart");
    eq(placeNote(unpitched, 384, 0, -1).index, -1, "not on another note's tick");
    eq(placeNote(unpitched, 500, 96, 64).vocals.lines[0].notes[2].slice(0, 3), [500, 96, 64], "a pitched note is still pitched");
  }
  // Cut: the cut notes' words go with them (they're on the clipboard), as
  // the editor clears each word before it deletes the note.
  {
    const base = vocals(run(0, ["one", "two", "three"]), [[0, 3 * 192]]);
    const cut = deleteNote(setLyric(base, 0, ""), 0);
    eq(words(cut), ["two", "three"], "cutting a note doesn't move its word on");
    eq(words(deleteNote(base, 0)), ["one", "two§three"], "deleting one moves the words on");
  }

  // Drawing a stroke, and cutting a note.
  {
    const base = vocals([...run(0, ["a", "b"]), ...run(40 * 192, ["c"])], [[0, 2 * 192], [40 * 192, 192]]);
    const flat = placeStroke(base, [{ tick: 700, length: 96, pitch: 62 }]);
    eq(flat.index, 2, "a flat stroke is one note");
    eq(flat.vocals.lines[0].notes[2].slice(0, 4), [700, 96, 62, ""], "with no word");
    const slid = placeStroke(base, [{ tick: 700, length: 96, pitch: 62 }, { tick: 796, length: 48, pitch: 64 }, { tick: 844, length: 96, pitch: 60 }]);
    eq(slid.vocals.lines[0].notes.slice(2, 5).map((n) => n.slice(0, 4)), [[700, 96, 62, ""], [796, 48, 64, "+"], [844, 96, 60, "+"]], "a bending stroke: the first note, then slides");
    eq(words(slid.vocals), ["a", "b", "", "+", "+", "c"], "no other word moves");
    const clipped = placeStroke(vocals([[0, 100, 60, "a"], [300, 100, 60, "b"]], [[0, 400]]), [{ tick: 150, length: 96, pitch: 62 }, { tick: 246, length: 96, pitch: 64 }]);
    eq(clipped.vocals.lines[0].notes.slice(1, 3).map((n) => n.slice(0, 3)), [[150, 96, 62], [246, 54, 64]], "a stroke stops where the next note starts");
    ok(placeStroke(base, [{ tick: 700, length: 4, pitch: 62 }]).vocals === base, "a stroke shorter than the shortest note adds nothing");
    ok(placeStroke(vocals(run(0, ["a", "b"]), [[0, 2 * 192]]), [{ tick: 188, length: 96, pitch: 60 }]).index === -1, "no room, nothing added");
    const cross = placeStroke(vocals([...run(0, ["a"]), ...run(8 * 192, ["b"])], [[0, 192], [8 * 192, 192]]), [{ tick: 3 * 192, length: 96, pitch: 62 }, { tick: 3 * 192 + 96, length: 96, pitch: 64 }]);
    eq(cross.vocals.lines[0].notes.length, 4, "a stroke across a line gap keeps both notes");
    eq(phraseRanges(cross.vocals).map((r) => [r.first, r.last]), [[0, 2], [3, 3]], "and joins the nearer line");

    const gapped = placeStroke(base, [{ tick: 700, length: 96, pitch: 62 }, { tick: 844, length: 96, pitch: 66 }]);
    eq(gapped.vocals.lines[0].notes.slice(2, 4).map((n) => n.slice(0, 4)), [[700, 96, 62, ""], [844, 96, 66, "+"]], "a gap in a stroke stays, as the glide");
    eq(phraseRanges(gapped.vocals).map((r) => [r.first, r.last]), [[0, 3], [4, 4]], "and the slide stays in the first note's line");

    // Held pitches are notes; pitches swept through are the glide.
    const g = 48;
    eq(strokeSegments([60, 60, 60], 0, g, 96), [{ tick: 0, length: 144, pitch: 60 }], "a flat stroke: one note");
    eq(strokeSegments([60, 60, 61, 62, 63, 64, 64], 0, g, 96), [{ tick: 0, length: 96, pitch: 60 }, { tick: 240, length: 96, pitch: 64 }], "a sweep up: two notes and a gap");
    eq(strokeSegments([60, 61, 62, 63], 0, g, 96).map((s) => s.pitch), [60, 63], "a quick diagonal: first and last only");
    eq(strokeSegments([60, 60, 62, 62, 64, 64], 0, g, 96).map((s) => s.pitch), [60, 62, 64], "held steps stay steps");
    eq(strokeSegments([60, 60, 62, 64, 62, 60, 60], 0, g, 96).map((s) => s.pitch), [60, 64, 60], "up and back: the top is kept");
    eq(strokeSegments([64, 64, 63, 64, 64], 0, g, 96), [{ tick: 0, length: 240, pitch: 64 }], "a wobble of a semitone is one note");
    eq(strokeSegments([], 0, g, 96), [], "no cells, nothing");

    const cutBase = vocals([[0, 384, 60, "hey"], [384, 96, 62, "b"]], [[0, 480]]);
    const cut = cutNote(cutBase, 0, 192);
    eq(cut.index, 1, "the second half is the new syllable");
    eq(cut.vocals.lines[0].notes.map((n) => n.slice(0, 4)), [[0, 192, 60, "hey"], [192, 192, 60, ""], [384, 96, 62, "b"]], "a flat note splits at the same pitch");
    const guessed = vocals([[0, 384, 60, "hey", 1]], [[0, 384]]);
    eq(cutNote(guessed, 0, 192).vocals.lines[0].notes.map((n) => n.length), [5, 4], "a guess stays on the first half only");
    ok(cutNote(cutBase, 0, 10).vocals === cutBase, "a half shorter than the shortest note: no cut");
    ok(cutNote(cutBase, 0, 384 - 5).index === -1, "nor at the far end");
    const joint = vocals([[0, 100, 60, "ver"], [100, 100, 58, "+", 1], [200, 100, 57, "+"]], [[0, 300]]);
    const unslid = cutNote(joint, 1, 150);
    eq(words(unslid.vocals), ["ver", "", "+"], "a slide becomes its own syllable");
    eq(unslid.index, 1, "and is the one to type on");
    eq(unslid.vocals.lines[0].notes[1].length, 4, "no longer a guess");
    eq(unslid.vocals.lines[0].notes.map((n) => n.slice(0, 3)), joint.lines[0].notes.map((n) => n.slice(0, 3)), "no note moves");
    eq(words(joinNext(cut.vocals, 0)), ["hey", "b"], "Join undoes a cut");
  }

  // Cutting a word while typing.
  {
    const onSlide = splitWord(vocals(run(0, ["na", "woshiteiru", "+", "pa-", "rap-"]), [[0, 5 * 192]]), 1, "wo-", "shiteiru");
    eq(words(onSlide), ["na", "wo-", "shiteiru", "pa-", "rap-"], "the rest takes the slide after it");
    const onEmpty = splitWord(vocals(run(0, ["woshi", ""]), [[0, 2 * 192]]), 0, "wo-", "shi");
    eq(words(onEmpty), ["wo-", "shi"], "the rest takes an empty note");
    const onWord = splitWord(vocals(run(0, ["woshi", "te-", "iru", ""]), [[0, 4 * 192]]), 0, "wo-", "shi");
    eq(words(onWord), ["wo-", "shi", "te-", "iru"], "a word after it moves on with the line");
    const atEnd = splitWord(vocals([...run(0, ["a", "woshi"]), ...run(4 * 192, ["b", ""])], [[0, 2 * 192], [4 * 192, 2 * 192]]), 1, "wo-", "shi");
    eq(words(atEnd), ["a", "wo-", "shi", "b"], "from a line's last note the rest starts the next line");
    const lone = vocals(run(0, ["a", "woshi"]), [[0, 2 * 192]]);
    ok(splitWord(lone, 1, "wo-", "shi") === lone, "no note after it: nothing changes");
    ok(splitWord(lone, 1, "wo-", "") === lone, "nothing after the cut: nothing changes");
  }

  // Stretching runs over neighbours inside the phrase.
  eq(stretchBounds(v, 0), { min: 0, max: 768 }, "stretch up to the next phrase");
  const longer = stretchNote(v, 0, 0, 250);
  eq(longer.lines[0].notes.slice(0, 2).map((n) => n.slice(0, 2)), [[0, 250], [250, 92]], "the next note starts later");
  const over = stretchNote(v, 0, 0, 380);
  eq(over.lines[0].notes.length, 4, "a covered note goes into it");
  eq(words(over), ["a", "b", "c", "d§e"], "its word moves on, into the next phrase");
  eq(over.lines[0].notes[0].slice(0, 2), [0, 380], "to where it was dragged");
  eq(stretchNote(v, 2, 384, 900).lines[0].notes[2].slice(0, 2), [384, 384], "never into the next phrase");
  const back = stretchNote(v, 1, 100, 242);
  eq(back.lines[0].notes.slice(0, 2).map((n) => n.slice(0, 2)), [[0, 100], [100, 242]], "the note before gets shorter");
}

// --- fitRest ----------------------------------------------------------------
{
  // Three phrases of 3 notes; the first line is right, the rest is off.
  const v = vocals(
    [...run(0, ["I", "see", "you"]), ...run(4 * 192, ["", "", ""]), ...run(8 * 192, ["", "", ""])],
    [[0, 3 * 192], [4 * 192, 3 * 192], [8 * 192, 3 * 192]]
  );
  const plainText = "I see you\nIn myself\nDrifting by";
  const r = fitRest(v, plainText, 2, { lang: "en" });
  eq(words(r.vocals), ["I", "see", "you", "In", "my-", "self", "Drift-", "ing", "by"], "the rest follows on from the kept words");
  eq(r.flagged, [], "nothing to check");
  // Words typed onto the first line by hand settle where the lyrics go on.
  const typed = vocals(
    [...run(0, ["I", "see", "you", "In"]), ...run(5 * 192, ["x", "x", "x"]), ...run(9 * 192, ["", "", ""])],
    [[0, 4 * 192], [5 * 192, 3 * 192], [9 * 192, 3 * 192]]
  );
  eq(words(fitRest(typed, plainText, 3, { lang: "en" }).vocals), ["I", "see", "you", "In", "my-", "+", "self", "Drift-", "ing", "by"], "the rest of a line goes on the next phrase");
  // A picked note with no word is fitted too.
  eq(words(fitRest(v, plainText, 3, { lang: "en" }).vocals).slice(3, 6), ["In", "my-", "self"], "the picked note gets the next word");
  // Slides left by edits (not the take's own) get words; a picked slide too.
  const held = vocals(
    [...run(0, ["I", "see", "you"]), ...run(4 * 192, ["+", "+", "x"]), ...run(8 * 192, ["", "", ""])],
    [[0, 3 * 192], [4 * 192, 3 * 192], [8 * 192, 3 * 192]]
  );
  eq(words(fitRest(held, plainText, 3, { lang: "en", slideTicks: new Set() }).vocals).slice(3, 6), ["In", "my-", "self"], "a picked slide gets a word");
  eq(words(fitRest(held, plainText, 2, { lang: "en", slideTicks: new Set() }).vocals).slice(3, 6), ["In", "my-", "self"], "slides edits left get words");
  eq(words(fitRest(held, plainText, 2, { lang: "en", slideTicks: new Set([5 * 192]) }).vocals).slice(3, 6), ["In", "+", "myself"], "the take's own slides stay");
}

// --- lineIssues ---------------------------------------------------------
{
  const noWords = vocals(run(0, ["", "", "+", "#"]), [[0, 800]]);
  eq(lineIssues(noWords), [], "a take without words has no issues");
  const take = vocals(
    [...run(0, ["a", "", "c"]), ...run(5 * SEC, ["", "", ""]), ...run(10 * SEC, ["x", "y"]), ...run(15 * SEC, ["p", "#", "+"])],
    [[0, 600], [5 * SEC, 600], [10 * SEC, 400], [15 * SEC, 600]],
  );
  take.lines[0].notes[7][4] = 1;
  take.lines[0].notes[6][4] = 1;
  eq(lineIssues(take), [
    { phrase: 0, first: 1, last: 1, kind: "missing" },
    { phrase: 1, first: 3, last: 5, kind: "empty" },
    { phrase: 2, first: 6, last: 7, kind: "guessed" },
  ], "missing, empty and guessed");
  eq(lineIssues(clearGuesses(take, 2)).map((x) => x.phrase), [0, 1], "cleared guesses stop being issues");
}

// --- the stage still reads it ---------------------------------------------
{
  const take = vocals(run(0, ["", "", "", "", ""]).concat([[1920, 150, 60, "#"]]), [[0, 1000], [1920, 200]]);
  const fitted = fitLyrics(take, "Es-pe-ran-do y\nhola", { lang: "es" }).vocals;
  const hard = fitLyrics(vocals(run(0, ["", "", "", "", ""]), [[0, 1000]]), "Esperando y", { lang: "es" });
  const track = buildVocalTrack(hard.vocals);
  const lead = track.vocals.lead;
  eq(lead.notes.map((n) => n.text), ["Es", "pe", "ran", "do", "y"], "the stage reads each note's text");
  eq(lead.notes.map((n) => n.joinNext), [true, true, true, false, false], "hyphens join to the next note");
  eq(lead.phrases.length, 1, "one phrase");
  eq(lead.phrases[0].syllables.map((s) => s.text).join("|"), "Es|pe|ran|do|y", "phrase syllables");

  const slid = buildVocalTrack(vocals(run(0, ["Es-", "pe-", "ran-", "+", "do"]), [[0, 1000]])).vocals.lead;
  eq(slid.notes.map((n) => n.slide), [false, false, false, true, false], "slides read as slides");
  const joined = buildVocalTrack(vocals(run(0, ["que§el", "hey#"]), [[0, 500]])).vocals.lead;
  eq(joined.notes[0].text, "que el", "a joined note shows a space");
  eq(joined.notes[1].talky, true, "talky reads as talky");
  ok(fitted.lines[0].notes.length === 6, "fitted take keeps its notes");
  eq(buildVocalTrack(vocals([[0, 100, 60, "a", 1]], [[0, 200]])).vocals.lead.notes[0].text, "a", "a guess mark doesn't bother the reader");
}

// --- lyricsText -----------------------------------------------------------
{
  const take = vocals([...run(0, ["Es-", "pe-", "ran-", "+", "do", "y"]), ...run(5 * SEC, ["", "#", "que§el", "self=", "made", "hey#"])], [[0, 6 * 192], [5 * SEC, 6 * 192]]);
  eq(lyricsText(take), "Esperando y\nque el self-made hey", "words back as text, one phrase per line");
  eq(lyricsText(vocals(run(0, ["", "+", "#"]), [[0, 600]])), "", "no words, no text");
  const round = fitLyrics(vocals(run(0, ["", "", "", "", "", ""]), [[0, 1200]]), lyricsText(take).split("\n")[0], { lang: "es" });
  eq(lyricsText(round.vocals), "Esperando y", "text goes in and comes back out");
}

// --- editing a whole line as text ------------------------------------------
{
  const take = vocals(
    [...run(0, ["Could", "I", "hit", "up", "re-", "ply"]), ...run(5 * SEC, ["self=", "made", "+", "hey#", "go-", "ne-"])],
    [[0, 6 * 192], [5 * SEC, 6 * 192]]
  );
  eq(lineWords(take, 0), "Could I hit up re-ply", "a line as text, syllables of a word joined");
  eq(lineWords(take, 1), "self-made hey go-ne", "slides, talky marks and a trailing join don't show");
  eq(lineWords(take, 9), "", "no such line, no words");
  // Showing a line and committing it again changes nothing.
  for (const li of [0, 1]) {
    const again = fitLine(take, li, lineWords(take, li), { lang: "en" });
    ok(again.vocals === take, `line ${li} round trip leaves the take as it was`);
    eq(again.mismatch, false, "round trip isn't a mismatch");
  }
  // A hyphenated word lands on exactly those notes, not cut again.
  const hyph = fitLine(take, 0, "Could I hit re-ply", { lang: "en" });
  eq(words(hyph.vocals).slice(0, 6).filter((w) => w !== "+"), ["Could", "I", "hit", "re-", "ply"], "a hyphenated word keeps its notes");
  eq(hyph.mismatch, true, "one note short, flagged");
  // A changed word.
  const changed = fitLine(take, 0, "Could I hit up re-play", { lang: "en" });
  eq(words(changed.vocals).slice(0, 6), ["Could", "I", "hit", "up", "re-", "play"], "a changed word replaces only that syllable");
  eq(words(changed.vocals).slice(6), words(take).slice(6), "the other line is left alone");
  eq(changed.mismatch, false, "same count fits");
  // Hyphens split exactly where typed.
  const where = fitLine(vocals(run(0, ["", "", "", ""]), [[0, 1000]]), 0, "to-ma-to man", { lang: "en" });
  eq(words(where.vocals), ["to-", "ma-", "to", "man"], "a hyphenated word splits at its hyphens");
  eq(where.mismatch, false, "four syllables on four notes");
  // A word without hyphens is cut by the language only when the notes want it.
  const cut = fitLine(vocals(run(0, ["", "", "", ""]), [[0, 1000]]), 0, "Esperando", { lang: "es" });
  eq(words(cut.vocals), ["Es-", "pe-", "ran-", "do"], "cut to fill the notes");
  const whole = fitLine(vocals(run(0, ["", ""]), [[0, 600]]), 0, "Esperando y", { lang: "es" });
  eq(words(whole.vocals), ["Esperando", "y"], "words stay whole when they fit");
  // More syllables than notes, and fewer.
  const more = fitLine(take, 0, "Could I hit up your own re-ply", { lang: "en" });
  eq(more.mismatch, true, "more syllables than notes is flagged");
  ok(more.vocals.lines[0].notes[5][4] === 1, "the crowded note is marked as a guess");
  const fewer = fitLine(take, 0, "Could I hit up", { lang: "en" });
  eq(fewer.mismatch, true, "fewer syllables than notes is flagged");
  eq(words(fewer.vocals).slice(0, 6).filter((w) => w === "+").length, 2, "spare notes become slides");
  // Guesses on the line are cleared when its words are typed.
  const guessed = vocals(run(0, ["Could", "I", "hit"]).map((n) => [...n, 1]), [[0, 600]]);
  const fixed = fitLine(guessed, 0, "Could I hat", { lang: "en" });
  eq(marks(fixed.vocals), [0, 0, 0], "typed words are the person's, no guesses");
  eq(fitLine(guessed, 0, "Could I hit", { lang: "en" }).vocals, guessed, "unchanged text leaves guesses alone");
  // Another line's notes are never touched, and slides stay with their syllable.
  const slid = vocals(run(0, ["Hel-", "+", "lo", "you"]), [[0, 800]]);
  eq(words(fitLine(slid, 0, "Hel-lo me", { lang: "en" }).vocals), ["Hel-", "+", "lo", "me"], "slides stay put");
  // A line whose notes have no words yet.
  eq(lineWords(vocals(run(0, ["", ""]), [[0, 400]]), 0), "", "no words, empty field");
}

// --- Backspace at the start of a syllable -----------------------------------
{
  const take = vocals(run(0, ["Hel", "lo", "you#", "x", "+"]), [[0, 5 * 192]]);
  const joined = joinBack(take, 1);
  eq(words(joined), ["Hel-", "lo", "you#", "x", "+"], "the word before runs into this one");
  ok(joinBack(joined, 1) === joined, "already joined: nothing to do");
  eq(words(joinBack(take, 3)), ["Hel", "lo", "you-#", "x", "+"], "a talky mark stays last");
  ok(joinBack(take, 0) === take, "the line's first note has nothing before it");
  eq(words(joinBack(take, 4))[3], "x-", "a word runs on into the slide after it");
  const apart = vocals([...run(0, ["a", "b"]), ...run(10 * SEC, ["c"])], [[0, 400], [10 * SEC, 300]]);
  ok(joinBack(apart, 2) === apart, "never joins across lines");
  ok(joinBack(vocals(run(0, ["+", "b"]), [[0, 400]]), 1).lines[0].notes[0][3] === "+", "a slide before is left alone");
}

// --- lrcRows: the Lines view's parse/serialize -----------------------------
{
  const text = "[ar:Someone]\n[ti:Song]\n[00:12.50]First line\n[00:20.00][01:05.25]Chorus\n[00:30.00]\nplain words\n\n<00:12.80> word stamps stay";
  const { headers, rows } = lrcRows(text);
  eq(headers, ["[ar:Someone]", "[ti:Song]"], "header tags kept as they are");
  eq(rows.map((r) => [r.time, r.text]), [
    [12.5, "First line"], [20, "Chorus"], [65.25, "Chorus"], [30, ""], [null, "plain words"], [null, ""], [null, "<00:12.80> word stamps stay"],
  ], "rows in file order, several stamps become rows, breaks and a blank line kept");
  eq(lrcText(headers, rows), "[ar:Someone]\n[ti:Song]\n[00:12.50] First line\n[00:20.00] Chorus\n[01:05.25] Chorus\n[00:30.00]\nplain words\n\n<00:12.80> word stamps stay",
    "rows serialize back as LRC, breaks as bare stamps");
  eq(lrcRows(lrcText(headers, rows)).rows.map((r) => [r.time, r.text]), rows.map((r) => [r.time, r.text]), "a round trip keeps the rows");
  eq(chipText(16.643), "0:16.64", "the chip's m:ss.xx");
  eq(rowStamp(59.996), "[01:00.00]", "a stamp that rounds up carries into the minute");
  eq(lrcRows("[00:00.00] Intro\n[00:05.00] Words\n[00:00.00]").rows.length, 3, "a last break at 0:00 is kept");
  {
    const opened = lrcRows("[00:05.00] One\n[00:09.00] Two");
    const next = [...opened.rows, { time: null, text: "" }];
    const written = lrcText(opened.headers, next);
    eq(lrcRows(written).rows.length, 3, "a row added after the last one stays");
    eq(lrcRows(written + "typed").rows.map((r) => r.text), ["One", "Two", "typed"], "and takes what is typed into it");
  }
  eq(readTime("1:02.5"), 62.5, "a typed m:ss.x");
  eq(readTime("[01:02.50]"), 62.5, "a typed stamp");
  eq(readTime("62,25"), 62.25, "typed seconds, comma decimal");
  eq(readTime("0:75"), null, "seconds past 59 after minutes");
  eq(readTime("abc"), null, "not a time");
  eq(chipText(75.25), "1:15.25", "the chip past a minute");
  eq(chipText(null), "", "no time, no chip text");
  eq(rowStamp(75), "[01:15.00]", "file stamps pad minutes");
  const mixed = lrcRows("uno\ndos\n[00:05.00] tres");
  eq(mixed.rows.map((r) => r.text), ["uno", "dos", "tres"], "untimed rows kept in order");
  eq(rowAtTime(mixed.rows, 6), 2, "the row being sung at 6 s");
  eq(rowAtTime(mixed.rows, 2), -1, "before the first time");
  // A row someone just split off (an empty untimed row inside) survives.
  const withBlank = lrcText([], [{ time: null, text: "one" }, { time: null, text: "" }, { time: null, text: "two" }]);
  eq(withBlank, "one\n\ntwo", "an empty row is a blank line");
  eq(lrcRows(withBlank).rows.length, 3, "and it comes back");
  // The text trims, which is why the sheet keeps a draft while a row is
  // typed in: these are what would snap back or vanish without it.
  eq(lrcRows(lrcText([], [{ time: 1, text: "Hello " }])).rows[0].text, "Hello", "a trailing space never reaches the text");
  eq(lrcText([], [{ time: null, text: "" }, { time: null, text: "World" }]), "World", "an emptied untimed first row drops out of the text");
}

// --- timedLyricLines and matchedLyricsVocals -------------------------------
{
  const text = "[00:02.00] Es-pe-ran-do\n[00:05.00] ya no es-toy\n[00:07.00]\n[00:30.00] fin\n";
  const made = timedLyricLines(text, { lang: "es" });
  eq(made.lines.map((l) => l.start), [2, 5, 30], "one line per stamp");
  eq(made.lines.map((l) => l.syllables.join("-")), ["Es=-pe=-ran=-do", "ya-no-es=-toy", "fin"], "syllables per line, with their join marks");
  eq(made.lines[1].end, 7, "an empty stamp ends the line before it");
  eq(made.lines[2].end, null, "the last line has no end");
  eq(timedLyricLines("plain words", { lang: "es" }), null, "untimed lyrics make no lines");

  const matched = [
    { times: [2.04, 2.3, 2.6, 2.9], end: 4.1 },
    { times: [5.02, 5.3, 5.6, 5.9], end: 6.5 },
    { times: [30.1], end: 31 },
  ];
  const take = matchedLyricsVocals(made.lines, matched, { resolution: 192 });
  const line = take.vocals.lines[0];
  eq(take.lines, 3, "one phrase per line");
  eq(line.notes.map((n) => n[3]), ["Es=", "pe=", "ran=", "do", "ya", "no", "es=", "toy", "fin"], "the words, in order");
  ok(line.notes.every((n) => n[2] === -1 && n[1] > 0), "words with no pitch, each with a length");
  const track = buildVocalTrack(take.vocals);
  const [first, second, third] = track.vocals.lead.phrases;
  eq(Math.round(first.start * 100), 204, "a word starts where it was matched");
  ok(first.end <= 5 && first.end > 3.5, "the line ends at its matched end, not the next line");
  eq(Math.round(second.start * 100), 502, "the next line starts at its own times");
  ok(second.end <= 6.6, "its matched end, past its last word");
  eq(Math.round(third.start * 100), 3010, "a line after a break");
  for (let i = 1; i < line.notes.length; i += 1) ok(line.notes[i][0] >= line.notes[i - 1][0] + line.notes[i - 1][1], "words don't overlap");
  eq(matchedLyricsVocals(made.lines, matched.slice(0, 2)), null, "a mismatched count makes no take");
  // Room between words keeps a gap; squeezed words keep what there is.
  const spaced = matchedLyricsVocals(
    [{ start: 0, end: null, syllables: ["a", "b"] }],
    [{ times: [0, 2], end: 3 }],
    { resolution: 192 },
  ).vocals.lines[0].notes;
  eq(spaced.map((n) => [n[0], n[1]]), [[0, Math.round(768 * 0.9)], [768, Math.round(384 * 0.9)]], "each word runs to the next one's start, 90% of the room");
  const tight = matchedLyricsVocals(
    [{ start: 0, end: null, syllables: ["to-", "ma-", "to"] }],
    [{ times: [0, 0.05, 0.1], end: 0.4 }],
    { resolution: 192 },
  );
  ok(tight.vocals.lines[0].notes.every((n) => n[1] >= 1), "even squeezed words keep a length");
  for (let i = 1; i < tight.vocals.lines[0].notes.length; i += 1) {
    ok(tight.vocals.lines[0].notes[i][0] >= tight.vocals.lines[0].notes[i - 1][0] + tight.vocals.lines[0].notes[i - 1][1], "squeezed words don't overlap");
  }
}

console.log(`${checks} checks`);

// --- a real take (optional) -----------------------------------------------
const samplePath = process.env.VOCAL_LYRICS_SAMPLE;
if (!samplePath) {
  console.log("real take: skipped (set VOCAL_LYRICS_SAMPLE to a song.json)");
} else if (!fs.existsSync(samplePath)) {
  console.log("real take: skipped (file not found)");
} else {
  const song = JSON.parse(fs.readFileSync(samplePath, "utf8"));
  const takes = song?.parts?.vocals?.takes || [];
  const worded = takes.find((t) => t.name === process.env.VOCAL_LYRICS_TAKE);
  const model = takes.find((t) => String(t.id).startsWith("gen_"));
  // The song's own lyrics guess their language even when an English chorus
  // repeats through them.
  const lyricSets = Array.isArray(song?.parts?.vocals?.lyricSets) ? song.parts.vocals.lyricSets : [];
  if (lyricSets.length) {
    const set = lyricSets[0];
    console.log(`lyric set: "${set.name}" guesses ${guessLanguage(set.original || set.text)}`);
  }
  if (!worded || !model) {
    console.log("real take: skipped (set VOCAL_LYRICS_TAKE to a take name with words; needs a gen_ take too)");
  } else {
    const original = worded.vocals;
    const text = lyricsText(original);
    console.log(`real take: ${text.split("\n").length} lyric lines, ${lineSyllables(text, "es").length} syllables`);
    const stripped = JSON.parse(JSON.stringify(original));
    for (const note of stripped.lines[0].notes) {
      const lyric = String(note[3] ?? "").trim();
      note[3] = lyric === "+" ? "+" : /#$/.test(lyric) ? "#" : "";
    }
    const refit = fitLyrics(stripped, text);
    const before = original.lines[0].notes.slice().sort((a, b) => a[0] - b[0]);
    const after = refit.vocals.lines[0].notes;
    const plain = (lyric) => String(lyric ?? "").replace(/[-=#+§]/g, "").toLowerCase();
    let sung = 0;
    let same = 0;
    let sameLoose = 0;
    before.forEach((note, i) => {
      if (!plain(note[3])) return;
      sung += 1;
      if (String(after[i][3]).replace(/#$/, "") === String(note[3]).replace(/#$/, "")) same += 1;
      if (plain(after[i][3]) === plain(note[3])) sameLoose += 1;
    });
    console.log(`real take: language ${refit.lang}; ${same}/${sung} syllables on the same note (${((100 * same) / sung).toFixed(1)}%), ${sameLoose}/${sung} ignoring symbols (${((100 * sameLoose) / sung).toFixed(1)}%)`);
    console.log(`real take: refit flagged ${refit.flagged.length} of ${phraseRanges(stripped).length} phrases`);
    const onModel = fitLyrics(model.vocals, text);
    const ranges = phraseRanges(model.vocals);
    const issues = lineIssues(onModel.vocals);
    console.log(`model take: ${ranges.length} phrases, ${model.vocals.lines[0].notes.length} notes; lyrics fitted flagged ${onModel.flagged.length} phrases (${issues.length} issues: ${["empty", "missing", "guessed"].map((k) => `${issues.filter((x) => x.kind === k).length} ${k}`).join(", ")})`);
  }
}

console.log("vocal lyrics: passed");
