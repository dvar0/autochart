// Words for a vocals take, and the edits a lyric editor makes to them.
//
// A take from the model has sung notes but no words. This fits pasted lyrics
// (plain text or LRC) onto its phrases and notes, and has the small operations
// the editor needs: move the words along, join two on one note, hold a
// syllable over a slide, and so on. It works on the saved tick form (see
// vocals.js); only the lead line is ever changed.
//
// A note is [tick, length, pitch, lyric], with an optional 5th item: 1 when
// the fitter had to guess there. Every function takes a vocals object and
// returns a new one; one that changes nothing returns the same object.

import { buildTempoMap } from "./tempoMap.js";
import { VOCALS_FORMAT, plainLyric } from "./vocals.js";
import { getLyricFlags, LyricSymbolFlags } from "../play/yarg/chart/tracks/lyrics/lyricSymbols.js";
import { isJapaneseText, syllabifyRomaji } from "../../../shared/jaLyrics.js";
import { vocalStarPowerForLine } from "../../../shared/starPowerRules.js";

const PITCH_MIN = 36;
const PITCH_MAX = 84;
// Symbols Rock Band reads in a lyric; typed words can't carry them.
const RB_SYMBOLS = /[+#^*%/$§_=<>|\\~`]/g;
const JOIN_FLAGS = LyricSymbolFlags.JoinWithNext | LyricSymbolFlags.HyphenateWithNext;

// ---------------------------------------------------------------------------
// Reading pasted lyrics

const SECTION_WORDS =
  "intro|verse|pre[- ]?chorus|chorus|bridge|outro|hook|refrain|interlude|instrumental|solo|break|coro|estribillo|verso|puente|ponte|refr[aã]o|estrofe|estrofa|pre[- ]?coro|final";
// Bare lines that are only a section name; "Solo" or "Final" alone could be a lyric.
const BARE_SECTION_WORDS =
  "intro|verse|pre[- ]?chorus|chorus|bridge|outro|refrain|interlude|instrumental|hook|estribillo|verso|puente|refr[aã]o|estrofe|estrofa";
const BRACKET_HEADER = new RegExp(`^\\(\\s*(?:${SECTION_WORDS})\\b[^)]*\\)$`, "iu");
const BARE_HEADER = new RegExp(`^(?:${BARE_SECTION_WORDS})(?:\\s*\\d+)?\\s*:?\\s*$`, "iu");
const NUMBERED_HEADER = new RegExp(`^(?:${SECTION_WORDS})(?:\\s*\\d+\\s*:?|\\s*:)\\s*$`, "iu");
const REPEAT_MARK = /\s*(?<![\p{L}\p{N}])[(\[]?\s*(?:x\s?\d{1,2}|\d{1,2}\s?x)\s*[)\]]?\s*$/iu;
const METADATA = /^\[[a-z#]+\s*:[^\]]*\]\s*$/i;
const STAMP = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;

function stampSeconds(minutes, seconds, fraction) {
  return Number(minutes) * 60 + Number(seconds) + (fraction ? Number(`0.${fraction}`) : 0);
}

// One sung line as plain words, or "" when it's a section header or a repeat mark.
function cleanLine(raw) {
  let s = raw
    .replace(/<\d{1,3}:\d{2}(?:[.:]\d{1,3})?>/g, " ")
    .replace(/[♪♫♬]/g, " ")
    .replace(/[–—]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!s) return "";
  if (/^\[[^\]]*\]$/.test(s) || BRACKET_HEADER.test(s) || BARE_HEADER.test(s) || NUMBERED_HEADER.test(s)) return "";
  s = s.replace(REPEAT_MARK, "").trim();
  return /[\p{L}\p{N}]/u.test(s) ? s : "";
}

// Plain text (one sung line per line) or LRC. `time` is the song time in
// seconds for an LRC line. `end` is when a line stops, when the file says so
// with an empty stamp after it.
export function parseLyrics(text) {
  const lines = [];
  let lastEntries = [];
  for (const rawLine of String(text ?? "").replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = rawLine.replace(/[\u200B-\u200D]/g, "").trim();
    if (!line || METADATA.test(line)) continue;
    const times = [];
    let rest = line.replace(/^(?:\s*\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\])+/, (head) => {
      for (const m of head.matchAll(STAMP)) times.push(stampSeconds(m[1], m[2], m[3]));
      return "";
    });
    rest = rest.replace(STAMP, " ");
    const words = cleanLine(rest);
    if (!words) {
      // An empty stamp after a line marks where it ends.
      if (times.length && !rest.trim()) {
        for (const entry of lastEntries) if (entry.end == null && times[0] > entry.time) entry.end = times[0];
      }
      continue;
    }
    lastEntries = times.length ? times.map((time) => ({ text: words, time })) : [{ text: words, time: null }];
    lines.push(...lastEntries);
  }
  const timed = lines.length > 0 && lines.every((l) => l.time != null);
  if (timed) {
    lines.sort((a, b) => a.time - b.time);
    return { lines, timed };
  }
  return { lines: lines.map(({ text: t }) => ({ text: t, time: null })), timed: false };
}

// ---------------------------------------------------------------------------
// Language

const COMMON_WORDS = {
  en: "the and you to of in is it that i my for on with be are this was but not we your all i'm don't it's can love baby when what know just like get got oh yeah go one see now how never never they there will".split(" "),
  es: "el los las una pero muy cuando yo eres soy estoy está tengo hay y en un es con para no me te se lo mi tu su al del como más qué ya porque nada todo siempre corazón sin".split(" "),
  pt: "os as uma não você nós mas muito com um eu tem está estou e em é da do dos das na ele ela meu minha seu sua tudo sim coração pra por que de se me te".split(" "),
};
const WORD_SETS = Object.fromEntries(Object.entries(COMMON_WORDS).map(([k, v]) => [k, new Set(v)]));

function countMatches(text, re) {
  return (text.match(re) || []).length;
}

// English, Spanish, Portuguese or Japanese, from the writing and common
// words. Japanese is kana or kanji. Each word counts once, so a repeated
// English chorus can't outvote the verses' Spanish. A guess; the person can
// pick the language.
export function guessLanguage(text) {
  if (isJapaneseText(text)) return "ja";
  const t = String(text ?? "").toLowerCase();
  const score = { en: 0, es: 0, pt: 0 };
  score.es += 3 * countMatches(t, /[ñ¿¡]/g);
  score.pt += 3 * countMatches(t, /[ãõ]/g) + 2 * countMatches(t, /ç/g) + countMatches(t, /[êôà]/g);
  // Accented a, e, i, o, u are at home in both Spanish and Portuguese.
  const accents = countMatches(t, /[áéíóú]/g);
  score.es += accents;
  score.pt += accents;
  const seen = new Set();
  for (const word of t.split(/[^\p{L}']+/u)) {
    if (!word || seen.has(word)) continue;
    seen.add(word);
    for (const lang of ["en", "es", "pt"]) if (WORD_SETS[lang].has(word)) score[lang] += 1;
  }
  let best = "en";
  for (const lang of ["es", "pt"]) if (score[lang] > score[best]) best = lang;
  return best;
}

// ---------------------------------------------------------------------------
// Syllables

const LATIN_ONSETS = new Set(["bl", "br", "cl", "cr", "dr", "fl", "fr", "gl", "gr", "pl", "pr", "tr"]);
const ENGLISH_ONSETS = new Set([...LATIN_ONSETS, "tw"]);
const ENGLISH_DIGRAPHS = new Set(["ch", "sh", "th", "ph", "wh", "ck", "gh"]);
const ENGLISH_CODA_UNITS = new Set(["ck", "ng", "gh"]);
const NG_SUFFIXES = new Set(["er", "ers", "ed", "ing", "ings", "y", "ly"]);

function letterInfo(match) {
  const nfd = match[0].normalize("NFC").toLowerCase().normalize("NFD");
  const marks = nfd.slice(1);
  return {
    start: match.index,
    base: nfd[0],
    accent: /[̀́]/.test(marks),
    tilde: marks.includes("̃"),
    diaeresis: marks.includes("̈"),
  };
}

const isVowelLetter = (l) => l != null && "aeiou".includes(l.base);

// Spanish and Portuguese: cells are vowels or consonant units ("ch", "ll", the
// silent u of "que").
function latinCells(L, lang) {
  const n = L.length;
  const cells = [];
  for (let i = 0; i < n; ) {
    const c = L[i];
    const next = L[i + 1];
    const after = L[i + 2];
    if ((c.base === "q" || c.base === "g") && next?.base === "u" && !next.diaeresis && after && "ei".includes(after.base)) {
      cells.push({ s: i, v: false, txt: `${c.base}u` });
      i += 2;
      continue;
    }
    const pair = c.base + (next?.base ?? "");
    if (pair === "ch" || (lang === "es" && (pair === "ll" || pair === "rr")) || (lang === "pt" && (pair === "lh" || pair === "nh"))) {
      cells.push({ s: i, v: false, txt: pair });
      i += 2;
      continue;
    }
    if (isVowelLetter(c)) {
      const strong = "aeo".includes(c.base) || (c.accent && !c.diaeresis);
      cells.push({ s: i, v: true, base: c.base, strong, tilde: c.tilde, txt: c.base });
    } else if (c.base === "y" && (i === n - 1 || n === 1)) {
      cells.push({ s: i, v: true, base: "y", strong: false, tilde: false, txt: "y" });
    } else {
      cells.push({ s: i, v: false, txt: c.base });
    }
    i += 1;
  }
  return cells;
}

function englishCells(L) {
  const n = L.length;
  const word = L.map((l) => l.base).join("");
  const cells = [];
  for (let i = 0; i < n; ) {
    const c = L[i];
    const next = L[i + 1];
    const pair = c.base + (next?.base ?? "");
    if (c.base === "q" && next?.base === "u") {
      cells.push({ s: i, v: false, txt: "qu" });
      i += 2;
      continue;
    }
    if (ENGLISH_DIGRAPHS.has(pair)) {
      cells.push({ s: i, v: false, txt: pair, coda: ENGLISH_CODA_UNITS.has(pair) });
      i += 2;
      continue;
    }
    if (pair === "ng") {
      const rest = word.slice(i + 2);
      const unit = rest === "" || (!"aeiouylr".includes(rest[0])) || NG_SUFFIXES.has(rest);
      if (unit) {
        cells.push({ s: i, v: false, txt: "ng", coda: true });
        i += 2;
        continue;
      }
    }
    if (isVowelLetter(c)) {
      cells.push({ s: i, v: true, base: c.base, txt: c.base });
    } else if (c.base === "y") {
      // Consonant at the start or between vowels when a vowel follows: yes, beyond.
      const consonant = isVowelLetter(next) && (i === 0 || isVowelLetter(L[i - 1]));
      cells.push({ s: i, v: !consonant, txt: "y" });
    } else if (c.base === "w") {
      const vowelish = i > 0 && isVowelLetter(L[i - 1]) && !isVowelLetter(next);
      cells.push({ s: i, v: vowelish, txt: "w" });
    } else {
      cells.push({ s: i, v: false, txt: c.base });
    }
    i += 1;
  }
  // "-ing" starts its own syllable after a vowel (be-ing, go-ing).
  if (n >= 4 && word.endsWith("ing")) {
    const cell = cells.find((x) => x.s === n - 3);
    if (cell?.v) cell.ing = true;
  }
  // Silent final e, -es and -ed, when the word has another vowel to carry it.
  const groups = cells.filter((x, k) => x.v && !(k > 0 && cells[k - 1].v)).length;
  if (groups >= 2) {
    const last = cells[cells.length - 1];
    const before = cells[cells.length - 2];
    const lastE = (cell) => cell?.v && cell.base === "e";
    if (lastE(last) && before && !before.v) {
      const beforeThat = cells[cells.length - 3];
      if (before.txt === "l" && beforeThat && !beforeThat.v) last.le = true;
      else last.v = false;
    } else if (before && lastE(before) && last.txt === "s" && !last.v) {
      const prev = cells[cells.length - 3];
      const sounded = prev && ["s", "x", "z", "c", "g", "sh", "ch"].includes(prev.txt);
      const afterVowel = prev?.v;
      if (prev && !afterVowel && !sounded) before.v = false;
    } else if (before && lastE(before) && last.txt === "d" && !last.v) {
      const prev = cells[cells.length - 3];
      if (prev && !prev.v && prev.txt !== "t" && prev.txt !== "d") before.v = false;
    }
  }
  return cells;
}

function hiatus(prev, cur, lang) {
  if (lang === "en") return Boolean(cur.ing);
  if (!prev.strong || !cur.strong) return false;
  // Portuguese nasal diphthongs: ão, ãe, õe.
  if (lang === "pt" && prev.tilde && (cur.base === "o" || cur.base === "e")) return false;
  return true;
}

// How many consonant units at the end of a run start the next syllable.
function onsetSize(run, nucleus, lang) {
  const len = run.length;
  const onsets = lang === "en" ? ENGLISH_ONSETS : LATIN_ONSETS;
  if (lang === "en") {
    const last = run[len - 1];
    if (nucleus.le) return len >= 2 && !run[len - 2].coda ? 2 : 1;
    if (last.coda) return 0;
    if (nucleus.ing) {
      if (last.txt.length === 1 || last.txt === "ch" || last.txt === "sh") {
        return len >= 2 && run[len - 2].txt === last.txt ? 1 : 0;
      }
      return last.txt === "th" ? 1 : 0;
    }
    if (len === 1) return last.txt === "v" || last.txt === "x" ? 0 : 1;
  } else if (len === 1) {
    return 1;
  }
  return onsets.has(run[len - 2].txt + run[len - 1].txt) ? 2 : 1;
}

// The cells where a new syllable starts.
function breakPoints(cells, lang) {
  const nuclei = [];
  for (let i = 0; i < cells.length; i += 1) {
    const cell = cells[i];
    if (!cell.v) continue;
    const prev = cells[i - 1];
    const last = nuclei[nuclei.length - 1];
    if (prev?.v && last && !hiatus(prev, cell, lang)) last.b = i;
    else nuclei.push({ a: i, b: i, ing: Boolean(cell.ing), le: Boolean(cell.le) });
  }
  const breaks = [];
  for (let k = 0; k + 1 < nuclei.length; k += 1) {
    const a = nuclei[k];
    const b = nuclei[k + 1];
    if (b.a === a.b + 1) {
      breaks.push(b.a);
      continue;
    }
    const run = cells.slice(a.b + 1, b.a);
    const first = cells[b.a];
    const m = onsetSize(run, { ing: first.ing, le: first.le }, lang);
    breaks.push(b.a - m);
  }
  return breaks;
}

// A word in syllables, with its letters, case and punctuation kept: the pieces
// join back into the word.
export function syllabify(word, lang = "en") {
  if (lang === "ja") return syllabifyRomaji(word);
  const w = String(word ?? "");
  const L = [...w.matchAll(/\p{L}\p{M}*/gu)].map(letterInfo);
  if (L.length < 2) return [w];
  const family = lang === "es" || lang === "pt" ? lang : "en";
  const cells = family === "en" ? englishCells(L) : latinCells(L, family);
  const breaks = breakPoints(cells, family);
  if (!breaks.length) return [w];
  const cuts = [0, ...breaks.map((b) => L[cells[b].s].start), w.length];
  const out = [];
  for (let i = 0; i + 1 < cuts.length; i += 1) {
    if (cuts[i + 1] > cuts[i]) out.push(w.slice(cuts[i], cuts[i + 1]));
  }
  return out.length ? out : [w];
}

// A line's words, each as the parts its hyphens split it into:
// "Could a self-made" -> [["Could"], ["a"], ["self", "made"]].
function wordParts(text) {
  const out = [];
  const spaced = String(text ?? "").replace(/[‐-―]/g, (ch) => (ch === "‐" || ch === "‑" ? "-" : " "));
  for (const token of spaced.split(/\s+/)) {
    const clean = token.replace(RB_SYMBOLS, "").replace(/^-+|-+$/g, "");
    if (!/[\p{L}\p{N}]/u.test(clean)) continue;
    out.push(clean.split(/-+/).filter(Boolean));
  }
  return out;
}

// A sung line as Rock Band syllables: "Esperando y" -> ["Es-","pe-","ran-","do","y"].
// A hyphenated word keeps its hyphen ("self=", "made" shows as "self-made").
export function lineSyllables(text, lang = guessLanguage(text)) {
  const out = [];
  for (const parts of wordParts(text)) {
    parts.forEach((part, p) => {
      const syl = syllabify(part, lang);
      syl.forEach((piece, k) => {
        const lastOfPart = k === syl.length - 1;
        if (!lastOfPart) out.push(`${piece}-`);
        else if (p < parts.length - 1) out.push(`${piece}=`);
        else out.push(piece);
      });
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// The take's notes and phrases

function leadIndex(vocals) {
  const lines = vocals?.lines;
  if (!Array.isArray(lines) || !lines.length) return -1;
  const i = lines.findIndex((line) => line.id === "lead");
  return i >= 0 ? i : 0;
}

// Copies of the lead's notes, in tick order.
function sortedNotes(line) {
  return (line.notes || [])
    .map((n, i) => [n.slice(), i])
    .sort((a, b) => a[0][0] - b[0][0] || a[1] - b[1])
    .map((x) => x[0]);
}

function noteEndSeconds(notes, i, secondsOf, resolution) {
  const [tick, length] = notes[i];
  const time = secondsOf(tick);
  if (length > 0) return secondsOf(tick + length);
  const next = notes[i + 1];
  const until = next ? secondsOf(next[0]) : time + 0.6;
  return Math.max(time + 0.08, Math.min(until - 0.04, time + Math.max(0.25, secondsOf(tick + resolution) - time)));
}

// The note index range of each lead phrase, as the stage groups them: the
// line's phrases, else a new phrase after a gap of two seconds. Notes outside
// any phrase get a range of their own, so every note is in exactly one.
function rangesOf(vocals, line, notes) {
  if (!notes.length) return [];
  const resolution = vocals.resolution || 192;
  let marks = [...(line.phrases || [])].sort((a, b) => a[0] - b[0]);
  if (!marks.length) {
    const tempoMap = buildTempoMap(vocals.sync || {}, resolution);
    const secondsOf = (tick) => tempoMap.tickToSeconds(tick);
    let start = notes[0][0];
    for (let i = 1; i <= notes.length; i += 1) {
      const gap = i < notes.length ? secondsOf(notes[i][0]) - noteEndSeconds(notes, i - 1, secondsOf, resolution) : Infinity;
      if (gap > 2) {
        const last = notes[i - 1];
        marks.push([start, Math.max(1, last[0] + Math.max(last[1], resolution / 2) - start)]);
        if (i < notes.length) start = notes[i][0];
      }
    }
  }
  const out = [];
  const add = (first, last, startTick, endTick) => out.push({ index: out.length, first, last, startTick, endTick });
  const endOf = (first, last) => {
    let end = 0;
    for (let i = first; i <= last; i += 1) end = Math.max(end, notes[i][0] + notes[i][1]);
    return end;
  };
  let cursor = 0;
  for (const [tick, length] of marks) {
    let c = cursor;
    while (c < notes.length && notes[c][0] < tick) c += 1;
    if (c > cursor) add(cursor, c - 1, notes[cursor][0], endOf(cursor, c - 1));
    cursor = c;
    const first = cursor;
    while (cursor < notes.length && notes[cursor][0] < tick + length) cursor += 1;
    if (cursor === first) continue;
    add(first, cursor - 1, tick, Math.max(tick + length, endOf(first, cursor - 1)));
  }
  if (cursor < notes.length) add(cursor, notes.length - 1, notes[cursor][0], endOf(cursor, notes.length - 1));
  return out;
}

function context(vocals) {
  const li = leadIndex(vocals);
  if (li < 0) return null;
  const line = vocals.lines[li];
  const notes = sortedNotes(line);
  return { li, line, notes, original: notes.map((n) => n.slice()), ranges: rangesOf(vocals, line, notes) };
}

function withNotes(vocals, li, notes) {
  return { ...vocals, lines: vocals.lines.map((line, i) => (i === li ? { ...line, notes } : line)) };
}

function sameNotes(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].length !== b[i].length) return false;
    for (let k = 0; k < a[i].length; k += 1) if (a[i][k] !== b[i][k]) return false;
  }
  return true;
}

// The new vocals, or the one we were given when nothing changed.
function finish(vocals, ctx) {
  return sameNotes(ctx.notes, ctx.original) ? vocals : withNotes(vocals, ctx.li, ctx.notes);
}

export function phraseRanges(vocals) {
  const li = leadIndex(vocals);
  if (li < 0) return [];
  const line = vocals.lines[li];
  return rangesOf(vocals, line, sortedNotes(line));
}

const lyricOf = (note) => String(note[3] ?? "");
const isSlide = (lyric) => lyric.trim() === "+";
const isFree = (lyric) => lyric.trim() === "" || lyric.trim() === "+";
const isTalky = (lyric) => Boolean(getLyricFlags(lyric) & LyricSymbolFlags.NonPitched);
const hasWord = (lyric) => plainLyric(lyric).replace(/\s+/g, "") !== "";

function put(note, lyric, guess = false) {
  note[3] = lyric;
  if (guess) note[4] = 1;
  else if (note.length > 4) note.length = 4;
}

const rangeAt = (ranges, i) => ranges.find((r) => i >= r.first && i <= r.last) || null;

// Two syllables on one note. Within a word they run together ("lo-" and "co"
// make "loco", "self=" and "made" make "self=made"); two words keep a "§"
// between them, which the game shows as a space ("que§el").
function glue(a, b) {
  if (a.endsWith("-")) return a.slice(0, -1) + b;
  if (a.endsWith("=")) return a + b;
  return `${a}§${b}`;
}

// Two syllables on one note, or what's left when one of them is nothing.
function joinOnto(target, incoming) {
  if (isFree(incoming)) return { lyric: target, joined: false };
  if (isFree(target)) return { lyric: incoming, joined: false };
  return { lyric: glue(target, incoming), joined: true };
}

// ---------------------------------------------------------------------------
// Words back out

// The take's words as plain text, one phrase per line.
export function lyricsText(vocals) {
  const ctx = context(vocals);
  if (!ctx) return "";
  const lines = [];
  for (const r of ctx.ranges) {
    let s = "";
    for (let i = r.first; i <= r.last; i += 1) {
      const raw = lyricOf(ctx.notes[i]);
      if (isSlide(raw)) continue;
      // "que§el" is two syllables on one note; each keeps its own join mark.
      for (const piece of raw.split("§")) {
        const flags = getLyricFlags(piece);
        if (flags & LyricSymbolFlags.HarmonyHidden) continue;
        const text = plainLyric(piece).trim();
        if (!text) continue;
        s += text;
        if (!(flags & JOIN_FLAGS)) s += " ";
      }
    }
    s = s.trim();
    if (s) lines.push(s);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Fitting lyrics onto a take

const SPLIT_PENALTY = 0.75;

// Which lines go to which phrases, in order, every one used. A line can span
// 1-3 phrases and 2-3 lines can share a phrase; the cost is how far the
// syllable counts are from the note counts.
function alignLines(lineCounts, slotCounts, maxSpan) {
  const L = lineCounts.length;
  const P = slotCounts.length;
  const prefix = (arr) => arr.reduce((acc, v) => (acc.push(acc[acc.length - 1] + v), acc), [0]);
  const sumS = prefix(lineCounts);
  const sumN = prefix(slotCounts);
  const cost = Array.from({ length: L + 1 }, () => new Array(P + 1).fill(Infinity));
  const back = Array.from({ length: L + 1 }, () => new Array(P + 1).fill(null));
  cost[0][0] = 0;
  for (let i = 0; i <= L; i += 1) {
    for (let j = 0; j <= P; j += 1) {
      const here = cost[i][j];
      if (!Number.isFinite(here)) continue;
      if (i < L) {
        for (let b = 1; b <= maxSpan && j + b <= P; b += 1) {
          const c = here + Math.abs(lineCounts[i] - (sumN[j + b] - sumN[j])) + SPLIT_PENALTY * (b - 1);
          if (c < cost[i + 1][j + b]) {
            cost[i + 1][j + b] = c;
            back[i + 1][j + b] = [i, j];
          }
        }
      }
      if (j < P) {
        for (let a = 2; a <= maxSpan && i + a <= L; a += 1) {
          const c = here + Math.abs(sumS[i + a] - sumS[i] - slotCounts[j]) + SPLIT_PENALTY * (a - 1);
          if (c < cost[i + a][j + 1]) {
            cost[i + a][j + 1] = c;
            back[i + a][j + 1] = [i, j];
          }
        }
      }
    }
  }
  if (!Number.isFinite(cost[L][P])) return null;
  const groups = [];
  let i = L;
  let j = P;
  while (i > 0 || j > 0) {
    const [pi, pj] = back[i][j];
    groups.unshift({
      lines: Array.from({ length: i - pi }, (_, k) => pi + k),
      phrases: Array.from({ length: j - pj }, (_, k) => pj + k),
    });
    i = pi;
    j = pj;
  }
  return groups;
}

// Cut a line's syllables between phrases at word ends, in proportion to their
// notes.
function splitAtWords(syllables, targets) {
  if (targets.length === 1) return [syllables];
  const ends = [];
  for (let e = 1; e < syllables.length; e += 1) {
    if (!(getLyricFlags(syllables[e - 1]) & JOIN_FLAGS)) ends.push(e);
  }
  const total = targets.reduce((a, b) => a + b, 0);
  const parts = [];
  let from = 0;
  let acc = 0;
  for (let p = 0; p < targets.length - 1; p += 1) {
    acc += targets[p];
    const want = total > 0 ? (acc / total) * syllables.length : ((p + 1) / targets.length) * syllables.length;
    let cut = syllables.length;
    let bestDistance = Infinity;
    for (const e of ends) {
      if (e <= from) continue;
      const d = Math.abs(e - want);
      if (d < bestDistance) {
        bestDistance = d;
        cut = e;
      }
    }
    if (cut <= from) cut = Math.min(from, syllables.length);
    parts.push(syllables.slice(from, cut));
    from = cut;
  }
  parts.push(syllables.slice(from));
  return parts;
}

// Lines to phrases by the times in an LRC: a line owns the phrases that start
// from just before its stamp until just before the next one.
function assignTimed(lyricLines, ranges, vocals) {
  const tempoMap = buildTempoMap(vocals.sync || {}, vocals.resolution || 192);
  const offset = Number(vocals.offset) || 0;
  const EARLY = 0.6;
  const starts = ranges.map((r) => tempoMap.tickToSeconds(r.startTick));
  const at = lyricLines.map((l) => l.time - offset);
  const last = lyricLines.length - 1;
  const lastEnd = lyricLines[last].end != null ? lyricLines[last].end - offset : at[last] + 6;
  const owner = starts.map((t) => {
    for (let k = 0; k <= last; k += 1) {
      const to = k < last ? at[k + 1] - EARLY : lastEnd;
      if (t >= at[k] - EARLY && t < to) return k;
    }
    return -1;
  });
  const chunks = ranges.map(() => []);
  const orphans = [];
  lyricLines.forEach((line, k) => {
    const own = owner.flatMap((o, j) => (o === k ? [j] : []));
    if (!own.length) {
      let nearest = 0;
      for (let j = 1; j < starts.length; j += 1) {
        if (Math.abs(starts[j] - at[k]) < Math.abs(starts[nearest] - at[k])) nearest = j;
      }
      orphans.push({ line: k, phrase: nearest });
      return;
    }
    const parts = splitAtWords(line.syl, own.map((j) => ranges[j].slotCount));
    own.forEach((j, p) => chunks[j].push({ line: k, syl: parts[p] }));
  });
  for (const { line, phrase } of orphans) chunks[phrase].push({ line, syl: lyricLines[line].syl });
  return chunks.map((list) => list.sort((a, b) => a.line - b.line).flatMap((c) => c.syl));
}

// Put syllables on one phrase's notes. Returns whether the counts didn't match.
function fitPhrase(notes, range, syllables, resolution, keepSlide = null) {
  const talky = new Map();
  const slots = [];
  // Slides the take was made with stay; ones an earlier fit guessed are open
  // again, so fitting twice gives the same words as fitting once.
  // `keepSlide` (when given) says which slides came with the take; the rest,
  // left by edits, are open too.
  const kept = (i) => isSlide(lyricOf(notes[i])) && !notes[i][4] && (!keepSlide || keepSlide(i));
  for (let i = range.first; i <= range.last; i += 1) {
    const lyric = lyricOf(notes[i]);
    talky.set(i, isTalky(lyric));
    if (kept(i)) continue;
    slots.push(i);
    put(notes[i], talky.get(i) ? "#" : "");
  }
  for (let i = range.first; i <= range.last; i += 1) if (isSlide(lyricOf(notes[i]))) put(notes[i], "+");
  const S = syllables.length;
  const N = slots.length;
  if (N === 0) return S > 0;
  const write = (slot, text, guess) => put(notes[slot], talky.get(slot) ? `${text}#` : text, guess);
  if (S === N) {
    slots.forEach((slot, k) => write(slot, syllables[k], false));
    return false;
  }
  if (S === 0) return true;
  if (S < N) {
    // Spare notes become slides: short ones that run on from the note before.
    const wanted = N - S;
    const candidates = [];
    for (let k = 1; k < N; k += 1) {
      const slot = slots[k];
      if (talky.get(slot)) continue;
      const before = slot > range.first ? notes[slot - 1] : null;
      const gap = before ? notes[slot][0] - (before[0] + before[1]) : Infinity;
      candidates.push({ k, legato: gap < resolution / 16 ? 0 : 1, length: notes[slot][1] });
    }
    candidates.sort((a, b) => a.legato - b.legato || a.length - b.length || a.k - b.k);
    const slides = new Set(candidates.slice(0, wanted).map((c) => c.k));
    let next = 0;
    slots.forEach((slot, k) => {
      if (slides.has(k)) put(notes[slot], "+", true);
      else if (next < S) write(slot, syllables[next++], false);
    });
    return true;
  }
  // More syllables than notes: the last notes take two or more each.
  const base = Math.floor(S / N);
  const extra = S % N;
  let next = 0;
  slots.forEach((slot, k) => {
    const take = base + (k >= N - extra ? 1 : 0);
    const text = syllables.slice(next, next + take).reduce(glue);
    next += take;
    write(slot, text, take > 1);
  });
  return true;
}

// When the line's words are still the converted morphemes, use the syllables
// that conversion stored. A word that was edited falls through to the parser.
function lineFromReadings(text, lang, readings, cursor) {
  if (lang !== "ja" || !Array.isArray(readings) || cursor == null) return null;
  let index = cursor;
  const groups = [];
  for (const parts of wordParts(text)) {
    const syllables = [];
    for (const part of parts) {
      const reading = readings[index];
      const letters = (value) => String(value ?? "").toLowerCase().replace(/[^a-z0-9']/g, "");
      if (!reading || letters(reading.romaji) !== letters(part)) return null;
      syllables.push(reading.syllables?.length ? reading.syllables : [part]);
      index += 1;
    }
    groups.push(syllables);
  }
  return { groups, cursor: index };
}

function readLines(text, lang, readings = null) {
  const parsed = parseLyrics(text);
  const useLang = lang || guessLanguage(parsed.lines.map((l) => l.text).join(" "));
  let cursor = 0;
  const lyricLines = parsed.lines.map((line) => {
    const stored = lineFromReadings(line.text, useLang, readings, cursor);
    if (stored) {
      cursor = stored.cursor;
      const syl = [];
      stored.groups.forEach((parts) => {
        parts.forEach((group, part) => {
          group.forEach((piece, k) => {
            const last = k === group.length - 1;
            if (!last) syl.push(`${piece}-`);
            else if (part < parts.length - 1) syl.push(`${piece}=`);
            else syl.push(piece);
          });
        });
      });
      return { ...line, syl };
    }
    return { ...line, syl: lineSyllables(line.text, useLang) };
  }).filter((line) => line.syl.length);
  return { timed: parsed.timed, lang: useLang, lyricLines };
}

// Put lyric lines on a run of phrases (note ranges), in order. Returns the
// positions in `ranges` that needed a guess or whose counts didn't match.
function fitOnto(vocals, notes, ranges, lyricLines, timed, keepSlide = null) {
  const resolution = vocals.resolution || 192;
  const kept = (i) => isSlide(lyricOf(notes[i])) && !notes[i][4] && (!keepSlide || keepSlide(i));
  for (const r of ranges) {
    r.slotCount = 0;
    for (let i = r.first; i <= r.last; i += 1) if (!kept(i)) r.slotCount += 1;
  }
  let perPhrase = ranges.map(() => []);
  if (lyricLines.length && timed) {
    perPhrase = assignTimed(lyricLines, ranges, vocals);
  } else if (lyricLines.length) {
    const lineCounts = lyricLines.map((l) => l.syl.length);
    const slotCounts = ranges.map((r) => r.slotCount);
    const groups = alignLines(lineCounts, slotCounts, 3) || alignLines(lineCounts, slotCounts, Math.max(lineCounts.length, slotCounts.length));
    for (const group of groups || []) {
      const all = group.lines.flatMap((k) => lyricLines[k].syl);
      const parts = splitAtWords(all, group.phrases.map((j) => ranges[j].slotCount));
      group.phrases.forEach((j, p) => {
        perPhrase[j] = parts[p];
      });
    }
  }
  const flagged = [];
  ranges.forEach((r, j) => {
    const mismatch = fitPhrase(notes, r, perPhrase[j] || [], resolution, keepSlide);
    let guessed = false;
    for (let i = r.first; i <= r.last; i += 1) if (notes[i][4] === 1) guessed = true;
    if (mismatch || guessed) flagged.push(j);
  });
  return flagged;
}

// A line made from timed lyrics lasts until the next one starts (less this
// gap, in seconds), or until the time its file gives for its end, but no
// longer than its syllables take sung slowly: a line before a break stops
// instead of hanging over it.
const TIMED_GAP = 0.12;
const SLOW_SYLLABLE = 0.55;
const MIN_LINE = 1.2;

function syllableWeight(syllable, last) {
  const letters = plainLyric(syllable).replace(/[^\p{L}\p{N}]/gu, "").length;
  return (1 + 0.08 * letters) * (last ? 1.6 : 1);
}

/**
 * The timed lines of an LRC (or null when the lyrics have no times): same-time
 * lines are one line, an empty stamp after a line is its end. Each line is
 * { start, end, syllables } in seconds.
 *
 * @param {string} text the lyrics, as LRC or plain text
 * @param {object} [options]
 * @param {string} [options.lang] how words split into syllables ("" guesses)
 * @param {object[]|null} [options.readings] a Japanese set's readings
 */
export function timedLyricLines(text, { lang = "", readings = null } = {}) {
  const { timed, lang: useLang, lyricLines } = readLines(text, lang, readings);
  if (!timed || !lyricLines.length) return null;
  // Lines stamped at the same time are sung as one.
  const lines = [];
  for (const line of lyricLines) {
    const last = lines[lines.length - 1];
    if (last && line.time - last.start < 0.05) {
      last.syllables = [...last.syllables, ...line.syl];
      if (line.end != null) last.end = line.end;
    } else {
      lines.push({ start: line.time, end: line.end ?? null, syllables: [...line.syl] });
    }
  }
  return { lines, lang: useLang };
}

/**
 * Where "Line by line" puts timed lines' syllables: each line from its start
 * to an end that leaves room for its words (never past the next line), and
 * each syllable at a share of that span, longer words and the line's last
 * taking more. Returns { start, end, at } per line, `at` the syllables'
 * starts as fractions of the span with 1 appended.
 *
 * @param {Array} lines timedLyricLines' lines ({ start, end, syllables })
 */
export function spreadLines(lines) {
  return lines.map((line, k) => {
    const start = Math.max(0, line.start);
    const next = lines[k + 1]?.start ?? Infinity;
    let end = Math.min(next - TIMED_GAP, start + Math.max(MIN_LINE, line.syllables.length * SLOW_SYLLABLE));
    if (line.end != null && line.end > start) end = Math.min(end, line.end);
    // Room for every syllable, but never past the next line's start.
    end = Math.max(end, start + 0.1 * line.syllables.length);
    if (end > next - TIMED_GAP) end = Math.max(start + (next - start) / 2, next - TIMED_GAP);
    const weights = line.syllables.map((syllable, i) => syllableWeight(syllable, i === line.syllables.length - 1));
    const total = weights.reduce((sum, weight) => sum + weight, 0);
    let sum = 0;
    const at = weights.map((weight) => {
      const share = sum / total;
      sum += weight;
      return share;
    });
    at.push(1);
    return { start, end, at };
  });
}

/**
 * A vocals take made from timed lyrics (LRC) alone, no model: each line is a
 * phrase starting at its time, its syllables spread across it as words with
 * no pitch (the games show them as lyrics; there's nothing to sing). Null
 * when the lyrics have no times.
 *
 * @param {string} text the lyrics, as LRC
 * @param {object} [options]
 * @param {string} [options.lang] how words split into syllables ("" guesses)
 * @param {object[]|null} [options.readings] a Japanese set's readings
 * @param {object|null} [options.sync] the beat map to put it on ({ bpms }); 120 BPM without one
 * @param {number} [options.resolution]
 */
export function timedLyricsVocals(text, { lang = "", readings = null, sync = null, resolution = 480 } = {}) {
  const made = timedLyricLines(text, { lang, readings });
  if (!made) return null;
  const useLang = made.lang;
  const lines = made.lines;
  const beats = sync?.bpms?.length ? sync : { bpms: [{ tick: 0, bpm: 120 }], timeSignatures: [] };
  const tempoMap = buildTempoMap(beats, resolution);
  const tickAt = (seconds) => Math.max(0, Math.round(tempoMap.secondsToTick(seconds)));
  const shortest = Math.max(1, Math.round(resolution / 16));
  const notes = [];
  const phrases = [];
  spreadLines(lines).forEach(({ start, end, at }, k) => {
    const line = lines[k];
    const first = tickAt(start);
    const span = tickAt(end) - first;
    line.syllables.forEach((syllable, i) => {
      const tick = first + Math.round(span * at[i]);
      const until = first + Math.round(span * at[i + 1]);
      // A small gap after each word, so they read as separate notes; a
      // squeezed word keeps what room it has.
      const room = until - tick;
      notes.push([tick, room > 0 ? Math.min(room, Math.max(shortest, Math.round(room * 0.9))) : 1, -1, syllable]);
    });
    phrases.push([first, Math.max(span, 1)]);
  });
  return {
    vocals: {
      format: VOCALS_FORMAT,
      source: "lyrics",
      resolution,
      offset: 0,
      sync: beats,
      lines: [{ id: "lead", notes, percussion: [], phrases, star: vocalStarPowerForLine({ notes, phrases }, resolution, beats, { style: "rb" }) }],
    },
    lang: useLang,
    lines: lines.length,
  };
}

/**
 * A vocals take from timed lyrics whose words were matched to the singing
 * (engine alignLyrics): each syllable starts where it is sung and runs to the
 * next one's start (90% of the room when there's more than an 1/8 beat), the
 * line's last to its matched end. Same take shape as timedLyricsVocals. Null
 * when the lines and times don't fit each other.
 *
 * @param {Array} lines timedLyricLines' lines ({ start, end, syllables })
 * @param {Array} matched one { times, end } per line, in seconds
 * @param {object} [options]
 * @param {object|null} [options.sync] the beat map ({ bpms }); 120 BPM without one
 * @param {number} [options.resolution]
 * @param {string} [options.lang]
 */
export function matchedLyricsVocals(lines, matched, { sync = null, resolution = 480, lang = "" } = {}) {
  if (!Array.isArray(lines) || !Array.isArray(matched) || lines.length !== matched.length || !lines.length) return null;
  const beats = sync?.bpms?.length ? sync : { bpms: [{ tick: 0, bpm: 120 }], timeSignatures: [] };
  const tempoMap = buildTempoMap(beats, resolution);
  const tickAt = (seconds) => Math.max(0, Math.round(tempoMap.secondsToTick(seconds)));
  const shortest = Math.max(1, Math.round(resolution / 16));
  const notes = [];
  const phrases = [];
  // Every start after the one before, across lines too: a line matched a
  // little late can't run into the next line's first word.
  let after = -1;
  const startsOf = lines.map((line, k) => {
    const times = matched[k]?.times;
    if (!line.syllables.length || !Array.isArray(times) || times.length !== line.syllables.length) return null;
    return line.syllables.map((_, i) => {
      after = Math.max(after + 1, tickAt(Math.max(0, Number(times[i]) || 0)));
      return after;
    });
  });
  lines.forEach((line, k) => {
    const starts = startsOf[k];
    if (!starts) return;
    const nextIndex = startsOf.findIndex((other, j) => j > k && other);
    const nextStart = nextIndex >= 0 ? startsOf[nextIndex][0] : Infinity;
    let endTick = Number.isFinite(Number(matched[k]?.end))
      ? tickAt(Math.max(0, Number(matched[k].end)))
      : starts[starts.length - 1] + Math.max(1, Math.round(resolution / 4));
    if (Number.isFinite(nextStart)) endTick = Math.min(endTick, Math.max(starts[0] + 1, nextStart - shortest));
    line.syllables.forEach((syllable, i) => {
      const start = starts[i];
      let end = i + 1 < starts.length ? starts[i + 1] : Math.max(start + 1, endTick);
      const room = end - start;
      // A small gap after each word, so they read as separate notes; a
      // squeezed word keeps what room it has.
      notes.push([start, room > resolution / 8 ? Math.max(1, Math.round(room * 0.9)) : Math.max(1, room), -1, syllable]);
    });
    const last = notes[notes.length - 1];
    phrases.push([starts[0], Math.max(1, last[0] + last[1] - starts[0])]);
  });
  if (!notes.length) return null;
  // Phrases must not overlap: a line squeezed against the next one lets go.
  for (let k = 0; k + 1 < phrases.length; k += 1) {
    const room = phrases[k + 1][0] - phrases[k][0] - 1;
    if (phrases[k][1] > room) phrases[k][1] = Math.max(1, room);
  }
  return {
    vocals: {
      format: VOCALS_FORMAT,
      source: "lyrics",
      resolution,
      offset: 0,
      sync: beats,
      lines: [{ id: "lead", notes, percussion: [], phrases, star: vocalStarPowerForLine({ notes, phrases }, resolution, beats, { style: "rb" }) }],
    },
    lang,
    lines: phrases.length,
  };
}

// Fit pasted lyrics (plain or LRC) onto the take. `flagged` lists the phrases
// that needed a guess, or whose note count didn't match.
export function fitLyrics(vocals, text, { lang, readings = null } = {}) {
  const { timed, lang: useLang, lyricLines } = readLines(text, lang, readings);
  const ctx = context(vocals);
  if (!ctx || !ctx.ranges.length || !lyricLines.length) {
    return { vocals, lang: useLang, lines: lyricLines.length, flagged: [] };
  }
  const flagged = fitOnto(vocals, ctx.notes, ctx.ranges, lyricLines, timed);
  return { vocals: finish(vocals, ctx), lang: useLang, lines: lyricLines.length, flagged };
}

// One line's words as plain text, syllables of a word joined with hyphens:
// "Could I hit up your re-ply". Slides follow their syllable, so they don't show.
export function lineWords(vocals, phraseIndex) {
  const ctx = context(vocals);
  const r = ctx?.ranges[phraseIndex];
  if (!r) return "";
  let out = "";
  for (let i = r.first; i <= r.last; i += 1) {
    const raw = lyricOf(ctx.notes[i]);
    if (isSlide(raw)) continue;
    for (const piece of raw.split("§")) {
      const flags = getLyricFlags(piece);
      if (flags & LyricSymbolFlags.HarmonyHidden) continue;
      const text = plainLyric(piece).trim().replace(/-+$/, "");
      if (!text) continue;
      out += text + (flags & JOIN_FLAGS ? "-" : " ");
    }
  }
  return out.replace(/[- ]+$/, "");
}

// Syllables for a line typed as text. A word with hyphens splits exactly
// there; a word without is cut by the language's rules only when `split`.
function typedSyllables(words, lang, split) {
  const out = [];
  for (const parts of words) {
    const pieces = parts.length === 1 && split ? syllabify(parts[0], lang) : parts;
    pieces.forEach((piece, k) => out.push(k < pieces.length - 1 ? `${piece}-` : piece));
  }
  return out;
}

// Put a line's words, typed as text, on that line's notes. Hyphens mark the
// syllables of a word; a word without any stays whole, unless the line has
// more notes than syllables and cutting its words gets closer to them. The
// words are the person's, so guesses on the line are cleared; `mismatch` says
// the counts still don't match (the notes the fitter had to guess are marked).
export function fitLine(vocals, phraseIndex, text, { lang } = {}) {
  const ctx = context(vocals);
  const r = ctx?.ranges[phraseIndex];
  const same = { vocals, mismatch: false };
  const collapse = (value) => String(value ?? "").trim().replace(/\s+/g, " ");
  if (!r || collapse(text) === collapse(lineWords(vocals, phraseIndex))) return same;
  const words = wordParts(text);
  const useLang = lang || guessLanguage(String(text));
  const { notes } = ctx;
  let nonSlide = 0;
  for (let i = r.first; i <= r.last; i += 1) if (!isSlide(lyricOf(notes[i]))) nonSlide += 1;
  const exact = typedSyllables(words, useLang, false);
  const cut = typedSyllables(words, useLang, true);
  let syllables = exact;
  if (exact.length !== nonSlide && Math.abs(cut.length - nonSlide) < Math.abs(exact.length - nonSlide)) syllables = cut;
  // Slides stay unless there are more syllables than notes to hold them.
  if (syllables.length <= nonSlide) {
    for (let i = r.first; i <= r.last; i += 1) if (isSlide(lyricOf(notes[i]))) put(notes[i], "+");
  }
  const old = ctx.original.map(lyricOf);
  const mismatch = fitPhrase(notes, r, syllables, vocals.resolution || 192);
  // A hyphen the take showed ("self=") or a join into the next line stays.
  let last = -1;
  for (let i = r.first; i <= r.last; i += 1) {
    const now = lyricOf(notes[i]);
    if (/=$/.test(old[i]) && /-$/.test(now) && plain(old[i]) === plain(now)) put(notes[i], old[i], notes[i][4] === 1);
    if (!isSlide(now) && hasWord(now)) last = i;
  }
  if (last >= 0 && JOIN_FLAGS & getLyricFlags(old[last]) && !(JOIN_FLAGS & getLyricFlags(lyricOf(notes[last])))) {
    put(notes[last], lyricOf(notes[last]) + (/=$/.test(old[last]) ? "=" : "-"), notes[last][4] === 1);
  }
  return { vocals: finish(vocals, ctx), mismatch };
}

// Letters only, for matching what's on the notes against the lyrics.
const plain = (s) => plainLyric(String(s)).toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

// How many of the lyrics' syllables the words in `done` (the notes so far,
// as plain letters) used up. The last letters typed settle it, the nearest
// place they end a syllable; a word typed by hand that isn't in the lyrics
// falls back to the count of letters.
function usedSyllables(syllables, done) {
  if (!done) return 0;
  const ends = [0];
  let all = "";
  for (const s of syllables) {
    all += plain(s);
    ends.push(all.length);
  }
  for (const size of [12, 6, 3]) {
    const tail = done.slice(-size);
    let best = -1;
    for (let k = 1; k < ends.length; k += 1) {
      if (ends[k] < tail.length || all.slice(ends[k] - tail.length, ends[k]) !== tail) continue;
      if (best < 0 || Math.abs(ends[k] - done.length) < Math.abs(ends[best] - done.length)) best = k;
    }
    if (best >= 0) return best;
  }
  let best = 0;
  for (let k = 1; k < ends.length; k += 1) if (Math.abs(ends[k] - done.length) < Math.abs(ends[best] - done.length)) best = k;
  return best;
}

// "Fit the rest from here": the words before this note stay; the lyrics after
// them are fitted again from this note on. After fixing one line by hand, the
// lines after it follow. `slideTicks` (the ticks of the slides the take was
// made with) opens up the slides edits left behind; the picked note always
// gets a word.
export function fitRest(vocals, text, noteIndex, { lang, slideTicks = null, readings = null } = {}) {
  const { timed, lang: useLang, lyricLines } = readLines(text, lang, readings);
  const ctx = context(vocals);
  const r = ctx && rangeAt(ctx.ranges, noteIndex);
  if (!r || !lyricLines.length) return { vocals, lang: useLang, flagged: [] };
  const { notes, ranges } = ctx;
  let done = "";
  for (let i = 0; i < noteIndex; i += 1) if (!isSlide(lyricOf(notes[i]))) done += plain(lyricOf(notes[i]));
  const stream = lyricLines.flatMap((line, k) => line.syl.map((s) => ({ k, s })));
  const used = usedSyllables(stream.map((x) => x.s), done);
  // What's left of the lyrics, line by line; the line it stopped in goes on
  // from there.
  const rest = [];
  for (const { k, s } of stream.slice(used)) {
    if (rest.length && rest[rest.length - 1].k === k) rest[rest.length - 1].syl.push(s);
    else rest.push({ ...lyricLines[k], k, syl: [s] });
  }
  const targets = [{ ...r, first: noteIndex, startTick: notes[noteIndex][0] }];
  for (const range of ranges) if (range.first > r.last) targets.push({ ...range });
  const picked = notes[noteIndex];
  const keepSlide = (i) => notes[i] !== picked && (!slideTicks || slideTicks.has(notes[i][0]));
  const flagged = fitOnto(vocals, notes, targets, rest, timed, keepSlide).map((j) => targets[j].index);
  return { vocals: finish(vocals, ctx), lang: useLang, flagged };
}

// ---------------------------------------------------------------------------
// Editing

// Everything on the notes of a phrase from `from` moves one later, `head`
// takes the spot at `from`, and what falls off the end joins the last note.
function shiftLater(notes, range, from, head) {
  const old = [];
  for (let i = range.first; i <= range.last; i += 1) old.push(lyricOf(notes[i]));
  const at = (i) => old[i - range.first];
  for (let i = from; i <= range.last; i += 1) put(notes[i], i === from ? head : at(i - 1));
  const overflow = at(range.last);
  if (!isFree(overflow)) {
    const last = notes[range.last];
    const { lyric } = joinOnto(lyricOf(last), overflow);
    put(last, lyric, true);
  }
}

// A word pushed off the end of phrase `r` starts the next phrase, whose words
// move one note on (what falls off that one joins its last note). With no
// phrase after, it joins `last`. `r.nextSize` is the next phrase's note count
// (see withNext), so this works while notes are being taken out.
function carryOn(notes, r, word, last) {
  if (isFree(word)) return;
  if (r.nextSize) {
    const first = r.last + 1;
    shiftLater(notes, { first, last: r.last + r.nextSize }, first, word);
  } else {
    put(last, joinOnto(lyricOf(last), word).lyric, true);
  }
}

const withNext = (ranges, r) => {
  const next = ranges[r.index + 1];
  return { ...r, nextSize: next ? next.last - next.first + 1 : 0 };
};

// "->": this note's syllable and the rest of the phrase move one note later,
// and this note holds the syllable before it.
export function pushWords(vocals, noteIndex) {
  const ctx = context(vocals);
  const r = ctx && rangeAt(ctx.ranges, noteIndex);
  if (!r) return vocals;
  const old = lyricOf(ctx.notes[noteIndex]);
  // A syllable on the last note starts the next phrase.
  if (noteIndex === r.last && !isFree(old)) {
    const span = withNext(ctx.ranges, r);
    if (!span.nextSize || noteIndex === r.first) return vocals;
    put(ctx.notes[noteIndex], "+");
    carryOn(ctx.notes, span, old, ctx.notes[noteIndex]);
    return finish(vocals, ctx);
  }
  for (let i = noteIndex; i <= r.last; i += 1) put(ctx.notes[i], lyricOf(ctx.notes[i]));
  shiftLater(ctx.notes, r, noteIndex, noteIndex === r.first ? "" : "+");
  return finish(vocals, ctx);
}

// "<-": this note's syllable and the rest of the phrase move one note earlier.
// Two syllables a push crowded onto the phrase's last note (marked guessed)
// spread back out, so a pull undoes a push. From a phrase's first note the
// syllable goes back to the end of the phrase before.
export function pullWords(vocals, noteIndex, { mark = true } = {}) {
  const ctx = context(vocals);
  const r = ctx && rangeAt(ctx.ranges, noteIndex);
  if (!r) return vocals;
  const back = noteIndex === r.first ? ctx.ranges[r.index - 1] : null;
  if (noteIndex === r.first && !back) return vocals;
  const { notes } = ctx;
  const old = [];
  for (let i = r.first; i <= r.last; i += 1) old.push(lyricOf(notes[i]));
  const at = (i) => old[i - r.first];
  const units = [];
  for (let i = noteIndex; i <= r.last; i += 1) units.push(at(i));
  const crowded = at(r.last);
  const cut = crowded.lastIndexOf("§");
  if (notes[r.last][4] && cut > 0) units.splice(units.length - 1, 1, crowded.slice(0, cut), crowded.slice(cut + 1));
  const target = back ? back.last : noteIndex - 1;
  const { lyric, joined } = joinOnto(lyricOf(notes[target]), units[0]);
  put(notes[target], lyric, joined && mark);
  for (let i = noteIndex; i <= r.last; i += 1) put(notes[i], units[i - noteIndex + 1] ?? "+");
  return finish(vocals, ctx);
}

// Two syllables on one note: this note takes the next one too.
export function mergeNext(vocals, noteIndex) {
  const ctx = context(vocals);
  const r = ctx && rangeAt(ctx.ranges, noteIndex);
  if (!r || noteIndex + 1 > r.last) return vocals;
  // Asked for, so not a guess.
  return pullWords(vocals, noteIndex + 1, { mark: false });
}

// Undo of a merge: "a§b" keeps "a", and "b" starts the next note, pushing the
// rest of the phrase along.
export function splitNote(vocals, noteIndex) {
  const ctx = context(vocals);
  const r = ctx && rangeAt(ctx.ranges, noteIndex);
  if (!r || noteIndex >= r.last) return vocals;
  const lyric = lyricOf(ctx.notes[noteIndex]);
  const cut = lyric.indexOf("§");
  if (cut < 0) return vocals;
  const head = lyric.slice(0, cut);
  const tail = lyric.slice(cut + 1);
  put(ctx.notes[noteIndex], head);
  for (let i = noteIndex + 1; i <= r.last; i += 1) put(ctx.notes[i], lyricOf(ctx.notes[i]));
  shiftLater(ctx.notes, r, noteIndex + 1, tail);
  return finish(vocals, ctx);
}

// A word cut in two while typing ("wo|shiteiru" and "-"): this note keeps
// `head`, and `tail` goes on to the next note. A next note that is free or
// only holds a slide takes it; one with a word moves on with the rest of the
// line. From a line's last note the tail starts the next line.
export function splitWord(vocals, noteIndex, head, tail) {
  const ctx = context(vocals);
  const r = ctx && rangeAt(ctx.ranges, noteIndex);
  if (!r || isFree(String(head ?? "")) || isFree(String(tail ?? ""))) return vocals;
  const { notes } = ctx;
  if (noteIndex === r.last) {
    const span = withNext(ctx.ranges, r);
    if (!span.nextSize) return vocals;
    put(notes[noteIndex], head);
    carryOn(notes, span, tail, notes[noteIndex]);
    return finish(vocals, ctx);
  }
  put(notes[noteIndex], head);
  const next = notes[noteIndex + 1];
  if (isFree(lyricOf(next))) {
    put(next, tail);
  } else {
    for (let i = noteIndex + 1; i <= r.last; i += 1) put(notes[i], lyricOf(notes[i]));
    shiftLater(notes, r, noteIndex + 1, tail);
  }
  return finish(vocals, ctx);
}

// A held note carries the syllable before it ("+"). On: like pushing the
// words. Off: the next syllable comes back onto this note.
export function setHold(vocals, noteIndex, on) {
  const ctx = context(vocals);
  const r = ctx && rangeAt(ctx.ranges, noteIndex);
  if (!r) return vocals;
  const lyric = lyricOf(ctx.notes[noteIndex]);
  if (on) return isSlide(lyric) ? vocals : pushWords(vocals, noteIndex);
  if (!isSlide(lyric)) return vocals;
  if (noteIndex === r.last) {
    put(ctx.notes[noteIndex], "");
    return finish(vocals, ctx);
  }
  return pullWords(vocals, noteIndex + 1);
}

// What a person typed for one note, symbols and all ("es-", "+", "hey#").
export function setLyric(vocals, noteIndex, raw) {
  const ctx = context(vocals);
  if (!ctx || noteIndex < 0 || noteIndex >= ctx.notes.length) return vocals;
  const lyric = String(raw ?? "").trim().replace(/\s+/g, "§");
  put(ctx.notes[noteIndex], lyric);
  return finish(vocals, ctx);
}

// Backspace at the start of a syllable: the word gap before it goes, so the
// note before runs into this one ("a" and "b" become "a-" and "b"). A note
// before that already runs on, holds a slide, has no word, or is on another
// line is left as it is.
export function joinBack(vocals, noteIndex) {
  const ctx = context(vocals);
  const r = ctx && rangeAt(ctx.ranges, noteIndex);
  if (!r || noteIndex <= r.first) return vocals;
  const prev = lyricOf(ctx.notes[noteIndex - 1]);
  if (isSlide(prev) || !hasWord(prev) || getLyricFlags(prev) & JOIN_FLAGS) return vocals;
  // The join mark goes before any talky mark at the end ("hey#" -> "hey-#").
  const mark = prev.search(/[#^*]*$/);
  return setLyric(vocals, noteIndex - 1, `${prev.slice(0, mark)}-${prev.slice(mark)}`);
}

export function setTalky(vocals, noteIndex, on) {
  const ctx = context(vocals);
  if (!ctx || noteIndex < 0 || noteIndex >= ctx.notes.length) return vocals;
  const note = ctx.notes[noteIndex];
  const lyric = lyricOf(note);
  if (isSlide(lyric)) return vocals;
  if (on) {
    if (isTalky(lyric)) return vocals;
    put(note, `${lyric}#`);
  } else {
    if (!isTalky(lyric)) return vocals;
    put(note, lyric.replace(/[#^*]+$/, ""));
  }
  return finish(vocals, ctx);
}

export function setPitch(vocals, noteIndex, pitch) {
  const ctx = context(vocals);
  const value = Math.round(Number(pitch));
  if (!ctx || noteIndex < 0 || noteIndex >= ctx.notes.length || !Number.isFinite(value)) return vocals;
  const note = ctx.notes[noteIndex];
  note[2] = Math.min(PITCH_MAX, Math.max(PITCH_MIN, value));
  if (note.length > 4) note.length = 4;
  return finish(vocals, ctx);
}

// ---------------------------------------------------------------------------
// Timing

// The line's phrase marks in tick order.
const marksOf = (line) => [...(line.phrases || [])].map((m) => m.slice()).sort((a, b) => a[0] - b[0]);

// The shortest note a drag leaves: a 64th.
export const minNoteTicks = (vocals) => Math.max(1, Math.round((vocals?.resolution || 192) / 16));

// Where a note may go in time: between the notes beside it, and inside the
// gap its phrase has between the phrases beside it. `mark` is its phrase's
// place among the line's phrase marks (-1 without one).
function boundsIn(ctx, noteIndex) {
  const { notes } = ctx;
  const note = notes[noteIndex];
  const prev = notes[noteIndex - 1];
  const next = notes[noteIndex + 1];
  let min = prev ? prev[0] + prev[1] : 0;
  let max = next ? next[0] : Infinity;
  const marks = marksOf(ctx.line);
  const mark = marks.findIndex(([tick, length]) => note[0] >= tick && note[0] < tick + length);
  if (mark > 0) min = Math.max(min, marks[mark - 1][0] + marks[mark - 1][1]);
  if (mark >= 0 && mark < marks.length - 1) max = Math.min(max, marks[mark + 1][0]);
  // Notes the take already had overlapping stay where they are.
  return { min: Math.min(min, note[0]), max: Math.max(max, note[0] + note[1]), marks, mark };
}

export function timingBounds(vocals, noteIndex) {
  const ctx = context(vocals);
  if (!ctx || !ctx.notes[noteIndex]) return null;
  const { min, max } = boundsIn(ctx, noteIndex);
  return { min, max };
}

// Move a note in time or change its length (and its pitch, when given), in
// one step. It stays between its neighbours; its phrase grows to hold it.
export function setTiming(vocals, noteIndex, tick, length, pitch = null) {
  const ctx = context(vocals);
  if (!ctx || !ctx.notes[noteIndex]) return vocals;
  const { min, max, marks, mark } = boundsIn(ctx, noteIndex);
  const note = ctx.notes[noteIndex];
  const len = Math.max(Math.min(minNoteTicks(vocals), max - min), Math.min(Math.round(length), max - min));
  const start = Math.max(min, Math.min(max - len, Math.round(tick)));
  note[0] = start;
  note[1] = len;
  if (pitch != null && Number.isFinite(Number(pitch))) note[2] = Math.min(PITCH_MAX, Math.max(PITCH_MIN, Math.round(Number(pitch))));
  let phrases = ctx.line.phrases;
  if (mark >= 0) {
    const [from, size] = marks[mark];
    const to = Math.max(from + size, start + len);
    const at = Math.min(from, start);
    if (at !== from || to !== from + size) {
      marks[mark] = [at, to - at];
      phrases = marks;
    }
  }
  if (phrases === ctx.line.phrases) return finish(vocals, ctx);
  return { ...vocals, lines: vocals.lines.map((line, i) => (i === ctx.li ? { ...line, notes: ctx.notes, phrases } : line)) };
}

// The words from the note after `noteIndex` to the end of the phrase move one
// note on; the last one carries into the next phrase (see carryOn).
function moveOn(notes, r, noteIndex) {
  const words = [];
  for (let i = noteIndex + 1; i <= r.last; i += 1) words.push(lyricOf(notes[i]));
  for (let i = noteIndex + 2; i <= r.last; i += 1) put(notes[i], words[i - noteIndex - 2]);
  carryOn(notes, r, words[words.length - 1], r.last > noteIndex + 1 ? notes[r.last] : notes[noteIndex]);
}

// The note after `noteIndex` (in phrase range `r`, from withNext) goes into
// it. Its word stays; the next note's word and the rest of the line move one
// note on, so no word is lost.
function joinInto(notes, r, noteIndex) {
  const a = notes[noteIndex];
  const b = notes[noteIndex + 1];
  const la = lyricOf(a);
  const lb = lyricOf(b);
  a[1] = Math.max(a[1], b[0] + b[1] - a[0]);
  if (isFree(lb)) {
    // Nothing to carry.
  } else if (la.trim() === "") {
    put(a, lb);
  } else {
    moveOn(notes, r, noteIndex);
  }
  notes.splice(noteIndex + 1, 1);
  r.last -= 1;
}

// The next note slides on from this one: it holds this note's syllable
// ("+"). The gap between them stays, as the glide. A word it had moves on
// with the rest of the line, as in joinInto.
function slideInto(notes, r, noteIndex) {
  const b = notes[noteIndex + 1];
  const lb = lyricOf(b);
  if (!isFree(lb)) moveOn(notes, r, noteIndex);
  put(b, "+");
}

// Two notes into one. At the same pitch: one note, running on to the end of
// the next. At another pitch: a slide, the voice gliding from this note to
// the next on one syllable. A slide already joined to this note (not a
// guess) is part of it, so the join goes on to the note after the slide.
export function joinNext(vocals, noteIndex) {
  const ctx = context(vocals);
  const r = ctx && rangeAt(ctx.ranges, noteIndex);
  if (!r) return vocals;
  const { notes } = ctx;
  let k = noteIndex;
  const joined = (x, y) => isSlide(lyricOf(y)) && !y[4] && y[2] !== x[2];
  while (k < r.last && joined(notes[k], notes[k + 1])) k += 1;
  if (k >= r.last) return vocals;
  const a = notes[k];
  const b = notes[k + 1];
  const owner = lyricOf(notes[noteIndex]);
  const glide = a[2] !== b[2] && owner.trim() !== "" && !isTalky(owner) && !isTalky(lyricOf(b));
  if (glide) slideInto(notes, withNext(ctx.ranges, r), k);
  else joinInto(notes, withNext(ctx.ranges, r), k);
  return finish(vocals, ctx);
}

// A new note with no word yet, at `tick` and `pitch` (-1 for an unpitched
// one), as long as `length` or up to the next note. It fits between the notes around it (or nothing
// is added). Inside a line it joins it; just outside one it joins the nearer
// line (within two bars); else it starts a line of its own. Returns the
// vocals and the new note's index.
export function placeNote(vocals, tick, length, pitch) {
  const ctx = context(vocals);
  if (!ctx) return { vocals, index: -1 };
  const { notes } = ctx;
  const shortest = minNoteTicks(vocals);
  const resolution = vocals.resolution || 192;
  let index = notes.findIndex((note) => note[0] >= tick);
  if (index < 0) index = notes.length;
  const prev = notes[index - 1];
  const next = notes[index];
  const start = Math.max(Math.round(tick), prev ? prev[0] + prev[1] : 0);
  const room = next ? next[0] - start : Infinity;
  // An unpitched note (pitch -1, a notes.chart's lyric) stays one: it may be
  // as short as nothing, but not on another note's tick.
  const unpitched = pitch != null && Number(pitch) < 0;
  const len = Math.min(Math.max(unpitched ? 0 : shortest, Math.round(Number(length) || 0)), room);
  if (unpitched ? !(room > 0) || (prev && start <= prev[0]) : len < shortest) return { vocals, index: -1 };
  const value = unpitched ? -1 : Math.min(PITCH_MAX, Math.max(PITCH_MIN, Math.round(Number(pitch) || 60)));
  notes.splice(index, 0, [start, len, value, ""]);
  const marks = marksOf(ctx.line);
  const end = start + len;
  if (!marks.length || marks.some(([at, size]) => start >= at && start < at + size)) {
    if (!marks.length) return { vocals: withNotes(vocals, ctx.li, notes), index };
    const inside = marks.findIndex(([at, size]) => start >= at && start < at + size);
    const [at, size] = marks[inside];
    marks[inside] = [at, Math.max(size, end - at)];
  } else {
    const before = [...marks].reverse().find(([at, size]) => at + size <= start);
    const after = marks.find(([at]) => at >= end);
    const gapBefore = before ? start - (before[0] + before[1]) : Infinity;
    const gapAfter = after ? after[0] - end : Infinity;
    const near = resolution * 8;
    if (Math.min(gapBefore, gapAfter) > near) {
      marks.push([start, len]);
      marks.sort((a, b) => a[0] - b[0]);
    } else if (gapBefore <= gapAfter) {
      before[1] = end - before[0];
    } else {
      after[1] = after[0] + after[1] - start;
      after[0] = start;
    }
  }
  const phrases = marks;
  return { vocals: { ...vocals, lines: vocals.lines.map((line, i) => (i === ctx.li ? { ...line, notes, phrases } : line)) }, index };
}

// A stroke drawn on the roll, as the pitch under the pointer at each grid
// step from `tick`, into the notes of its syllable. A pitch held for `hold`
// ticks is a note, and so are the first, the last, and where the stroke
// turns back (two semitones or more from the note before). Pitches only
// passed through are left out: the gap they leave is the glide. Returns
// [{ tick, length, pitch }] for placeStroke.
export function strokeSegments(cells, tick, grid, hold) {
  const runs = [];
  cells.forEach((pitch, i) => {
    const last = runs[runs.length - 1];
    if (last?.pitch === pitch) last.count += 1;
    else runs.push({ pitch, from: i, count: 1 });
  });
  const kept = [];
  runs.forEach((run, i) => {
    const before = kept[kept.length - 1];
    const prev = runs[i - 1];
    const next = runs[i + 1];
    const turns = prev && next &&
      Math.sign(run.pitch - prev.pitch) !== Math.sign(next.pitch - run.pitch) &&
      Math.abs(run.pitch - before.pitch) >= 2;
    if (before && next && run.count * grid < hold && !turns) return;
    if (before?.pitch === run.pitch) before.count = run.from + run.count - before.from;
    else kept.push({ ...run });
  });
  return kept.map((run) => ({ tick: tick + run.from * grid, length: run.count * grid, pitch: run.pitch }));
}

// One stroke drawn on the roll: `segments` ([{ tick, length, pitch }], in
// order) become one syllable. The first note has no word yet and fits in as
// placeNote has it; every later one is a slide. A gap between two segments is
// where the voice glides from one pitch to the next. The stroke stops where
// it runs into a note, and its slides stay in the first note's line. Returns
// the vocals and the first note's index (-1 when nothing was added).
export function placeStroke(vocals, segments) {
  const total = segments.reduce((sum, seg) => sum + seg.length, 0);
  if (!segments.length || total < minNoteTicks(vocals)) return { vocals, index: -1 };
  const first = placeNote(vocals, segments[0].tick, segments[0].length, segments[0].pitch);
  if (first.index < 0 || segments.length < 2) return first;
  const ctx = context(first.vocals);
  const { notes } = ctx;
  const shortest = minNoteTicks(vocals);
  let at = first.index;
  for (const seg of segments.slice(1)) {
    const prev = notes[at];
    const next = notes[at + 1];
    const start = Math.max(Math.round(seg.tick), prev[0] + prev[1]);
    const len = Math.min(Math.max(shortest, Math.round(seg.length)), next ? next[0] - start : Infinity);
    if (len < shortest) break;
    notes.splice(at + 1, 0, [start, len, Math.min(PITCH_MAX, Math.max(PITCH_MIN, Math.round(seg.pitch))), "+"]);
    at += 1;
  }
  const marks = marksOf(ctx.line);
  const head = notes[first.index][0];
  const own = marks.findIndex(([tick, length]) => head >= tick && head < tick + length);
  if (own >= 0) {
    const last = notes[at];
    const limit = marks[own + 1] ? marks[own + 1][0] : Infinity;
    marks[own][1] = Math.max(marks[own][1], Math.min(limit, last[0] + last[1]) - marks[own][0]);
  }
  const out = withNotes(first.vocals, ctx.li, notes);
  if (own >= 0) out.lines[ctx.li] = { ...out.lines[ctx.li], phrases: marks };
  return { vocals: out, index: first.index };
}

// The opposite of joining. A slide note becomes a syllable of its own (no
// word yet, nothing moves). Any other note is cut in two at `tick` (when
// both halves keep the shortest note length): the first half keeps the word,
// the second is a new syllable with none. Returns the vocals and the index
// of the new syllable (-1 when nothing was cut).
export function cutNote(vocals, noteIndex, tick) {
  const ctx = context(vocals);
  const note = ctx?.notes[noteIndex];
  if (!note) return { vocals, index: -1 };
  if (isSlide(lyricOf(note))) {
    put(note, "");
    return { vocals: finish(vocals, ctx), index: noteIndex };
  }
  const shortest = minNoteTicks(vocals);
  const at = Math.round(tick);
  if (at - note[0] < shortest || note[0] + note[1] - at < shortest) return { vocals, index: -1 };
  const end = note[0] + note[1];
  note[1] = at - note[0];
  ctx.notes.splice(noteIndex + 1, 0, [at, end - at, note[2], ""]);
  return { vocals: withNotes(vocals, ctx.li, ctx.notes), index: noteIndex + 1 };
}

// A note nobody sings (a synth the model took for a voice) goes. Its word
// isn't lost: the next note takes it when that one has none (or is a slide),
// else the rest of the line moves one note on (see carryOn). The last note
// of a line gives it to the note before; a line's only note, to the next
// line. A line left with no notes goes too.
export function deleteNote(vocals, noteIndex) {
  const ctx = context(vocals);
  const r = ctx && rangeAt(ctx.ranges, noteIndex);
  if (!r) return vocals;
  const { notes } = ctx;
  const note = notes[noteIndex];
  const word = lyricOf(note);
  const span = withNext(ctx.ranges, r);
  const before = noteIndex > r.first ? notes[noteIndex - 1] : null;
  if (!isFree(word)) {
    if (noteIndex < r.last) {
      const words = [];
      for (let i = noteIndex + 1; i <= r.last; i += 1) words.push(lyricOf(notes[i]));
      put(notes[noteIndex + 1], word);
      if (!isFree(words[0])) {
        for (let i = noteIndex + 2; i <= r.last; i += 1) put(notes[i], words[i - noteIndex - 2]);
        carryOn(notes, span, words[words.length - 1], notes[r.last]);
      }
    } else if (before) {
      // The line's last note: the word stays in its line.
      put(before, joinOnto(lyricOf(before), word).lyric, !isFree(lyricOf(before)));
    } else {
      carryOn(notes, span, word, before);
    }
  }
  notes.splice(noteIndex, 1);
  if (r.first !== r.last) return withNotes(vocals, ctx.li, notes);
  const phrases = marksOf(ctx.line).filter(([tick, length]) => !(note[0] >= tick && note[0] < tick + length));
  return { ...vocals, lines: vocals.lines.map((line, i) => (i === ctx.li ? { ...line, notes, phrases } : line)) };
}

// How far a note's ends may be stretched: back to just after the start of
// the note before (which gets shorter), on to the start of the next phrase
// (the notes in between get shorter, or go into this one).
function stretchLimits(ctx, noteIndex, shortest) {
  const { notes } = ctx;
  const note = notes[noteIndex];
  const r = rangeAt(ctx.ranges, noteIndex);
  const prev = notes[noteIndex - 1];
  const { marks, mark } = boundsIn(ctx, noteIndex);
  let min = prev ? prev[0] + (noteIndex - 1 >= r.first ? shortest : prev[1]) : 0;
  let max = r.last + 1 < notes.length ? notes[r.last + 1][0] : Infinity;
  if (mark > 0) min = Math.max(min, marks[mark - 1][0] + marks[mark - 1][1]);
  if (mark >= 0 && mark < marks.length - 1) max = Math.min(max, marks[mark + 1][0]);
  return { min: Math.min(min, note[0]), max: Math.max(max, note[0] + note[1]), r, marks, mark };
}

export function stretchBounds(vocals, noteIndex) {
  const ctx = context(vocals);
  if (!ctx || !ctx.notes[noteIndex]) return null;
  const { min, max } = stretchLimits(ctx, noteIndex, minNoteTicks(vocals));
  return { min, max };
}

// Stretch a note by either end to [tick, tick + length]. Running into the
// note before shortens it; running into the notes after shortens the one it
// reaches and takes in the ones it covers (their words move on, see
// joinInto). It never leaves its phrase.
export function stretchNote(vocals, noteIndex, tick, length) {
  const ctx = context(vocals);
  if (!ctx || !ctx.notes[noteIndex]) return vocals;
  const shortest = minNoteTicks(vocals);
  const { notes } = ctx;
  const { min, max, r, marks, mark } = stretchLimits(ctx, noteIndex, shortest);
  const start = Math.max(min, Math.min(Math.round(tick), max - shortest));
  const end = Math.min(max, Math.max(start + shortest, Math.round(tick + length)));
  const prev = notes[noteIndex - 1];
  if (prev && noteIndex - 1 >= r.first && prev[0] + prev[1] > start) prev[1] = Math.max(shortest, start - prev[0]);
  const note = notes[noteIndex];
  note[0] = start;
  note[1] = end - start;
  const range = withNext(ctx.ranges, r);
  while (noteIndex < range.last) {
    const next = notes[noteIndex + 1];
    if (next[0] >= end) break;
    if (next[0] + next[1] - end < shortest) {
      joinInto(notes, range, noteIndex);
      note[1] = Math.max(end, note[0] + note[1]) - start;
    } else {
      next[1] = next[0] + next[1] - end;
      next[0] = end;
      break;
    }
  }
  let phrases = ctx.line.phrases;
  if (mark >= 0) {
    const [from, size] = marks[mark];
    const at = Math.min(from, note[0]);
    const to = Math.max(from + size, note[0] + note[1]);
    if (at !== from || to !== from + size) {
      marks[mark] = [at, to - at];
      phrases = marks;
    }
  }
  if (phrases === ctx.line.phrases) return finish(vocals, ctx);
  return { ...vocals, lines: vocals.lines.map((line, i) => (i === ctx.li ? { ...line, notes, phrases } : line)) };
}

// "Looks right": drop the guess marks in one phrase.
export function clearGuesses(vocals, phraseIndex) {
  const ctx = context(vocals);
  const r = ctx?.ranges[phraseIndex];
  if (!r) return vocals;
  for (let i = r.first; i <= r.last; i += 1) if (ctx.notes[i].length > 4) ctx.notes[i].length = 4;
  return finish(vocals, ctx);
}

// The phrases that need a look. One entry per phrase, the most important
// reason first: "empty" (no words where other phrases have some), "missing"
// (a sung note with no word) or "guessed". first and last are the notes the
// reason is about.
export function lineIssues(vocals) {
  const ctx = context(vocals);
  if (!ctx) return [];
  const { notes, ranges } = ctx;
  const worded = ranges.map((r) => {
    for (let i = r.first; i <= r.last; i += 1) if (hasWord(lyricOf(notes[i]))) return true;
    return false;
  });
  if (!worded.some(Boolean)) return [];
  const issues = [];
  ranges.forEach((r, j) => {
    if (!worded[j]) {
      issues.push({ phrase: j, first: r.first, last: r.last, kind: "empty" });
      return;
    }
    const missing = [];
    const guessed = [];
    for (let i = r.first; i <= r.last; i += 1) {
      const lyric = lyricOf(notes[i]);
      if (lyric.trim() === "" && !isTalky(lyric)) missing.push(i);
      if (notes[i][4] === 1) guessed.push(i);
    }
    if (missing.length) issues.push({ phrase: j, first: missing[0], last: missing[missing.length - 1], kind: "missing" });
    else if (guessed.length) issues.push({ phrase: j, first: guessed[0], last: guessed[guessed.length - 1], kind: "guessed" });
  });
  return issues;
}
