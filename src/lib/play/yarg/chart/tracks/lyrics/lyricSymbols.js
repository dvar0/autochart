// Ported from YARG.Core Chart/Tracks/Lyrics/LyricSymbols.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).
// Rich text is handled by utility/richTextUtils.js. The lyric events a chart loads keep their tags (stripForLyrics
// leaves the ones Clone Hero allows); the words over vocal notes have all of them removed (stripForVocals).

import { ALL_TAGS, RichTextTags, replaceColorNames, stripRichTextTags } from "../../../utility/richTextUtils.js";

export const LyricSymbolFlags = Object.freeze({
    None: 0,
    JoinWithNext: 1 << 0,
    NonPitched: 1 << 1,
    LenientScoring: 1 << 2,
    PitchSlide: 1 << 4,
    HarmonyHidden: 1 << 5,
    StaticShift: 1 << 6,
    RangeShift: 1 << 7,
    HyphenateWithNext: 1 << 8,
});

export const LYRIC_JOIN_SYMBOL = "-";
export const LYRIC_JOIN_HYPHEN_SYMBOL = "=";
export const PITCH_SLIDE_SYMBOL = "+";
export const NONPITCHED_SYMBOL = "#";
export const NONPITCHED_LENIENT_SYMBOL = "^";
export const NONPITCHED_UNKNOWN_SYMBOL = "*";
export const RANGE_SHIFT_SYMBOL = "%";
export const STATIC_SHIFT_SYMBOL = "/";
export const HARMONY_HIDE_SYMBOL = "$";
export const JOINED_SYLLABLE_SYMBOL = "§";
export const SPACE_ESCAPE_SYMBOL = "_";

const LYRICS_STRIP_SYMBOLS = [
    LYRIC_JOIN_SYMBOL, PITCH_SLIDE_SYMBOL, NONPITCHED_SYMBOL, NONPITCHED_LENIENT_SYMBOL,
    NONPITCHED_UNKNOWN_SYMBOL, RANGE_SHIFT_SYMBOL, STATIC_SHIFT_SYMBOL, HARMONY_HIDE_SYMBOL,
];

const LYRICS_SYMBOL_REPLACEMENTS = [
    [LYRIC_JOIN_HYPHEN_SYMBOL, "-"],
    [JOINED_SYLLABLE_SYMBOL, " "],
    [SPACE_ESCAPE_SYMBOL, " "],
];

export function getFlagForSymbol(symbol) {
    switch (symbol) {
        case LYRIC_JOIN_SYMBOL: return LyricSymbolFlags.JoinWithNext;
        case LYRIC_JOIN_HYPHEN_SYMBOL: return LyricSymbolFlags.HyphenateWithNext;
        case PITCH_SLIDE_SYMBOL: return LyricSymbolFlags.PitchSlide;
        case NONPITCHED_SYMBOL: return LyricSymbolFlags.NonPitched;
        case NONPITCHED_LENIENT_SYMBOL: return LyricSymbolFlags.NonPitched | LyricSymbolFlags.LenientScoring;
        case NONPITCHED_UNKNOWN_SYMBOL: return LyricSymbolFlags.NonPitched;
        case RANGE_SHIFT_SYMBOL: return LyricSymbolFlags.RangeShift;
        case STATIC_SHIFT_SYMBOL: return LyricSymbolFlags.StaticShift;
        case HARMONY_HIDE_SYMBOL: return LyricSymbolFlags.HarmonyHidden;
        default: return LyricSymbolFlags.None;
    }
}

export function getLyricFlags(lyric) {
    let flags = LyricSymbolFlags.None;
    if (lyric.length === 0) return flags;

    // Flags at the start of the lyric: only the harmony hide symbol is valid here
    if (lyric[0] === HARMONY_HIDE_SYMBOL) flags |= LyricSymbolFlags.HarmonyHidden;

    // Flags at the end of the lyric
    for (; lyric.length > 0; lyric = lyric.slice(0, -1)) {
        const flag = getFlagForSymbol(lyric[lyric.length - 1]);
        if (flag === LyricSymbolFlags.None) break;
        flags |= flag;
    }
    return flags;
}

// Returns the (possibly replaced) lyric text; the C# takes the span by ref.
export function deferredLyricJoinWorkaround(lyrics, lyric, addHyphen, LyricEventClass) {
    if (lyrics.length > 0 && !lyrics[lyrics.length - 1].joinOrHyphenateWithNext && (lyric === "+-" || lyric === "-+")) {
        const other = lyrics[lyrics.length - 1];
        const text = addHyphen ? `${other.text}-` : other.text;
        lyrics[lyrics.length - 1] = new LyricEventClass(other.flags | LyricSymbolFlags.JoinWithNext, text, other.time, other.tick, other.isCensorable);
        return "+";
    }
    return lyric;
}

// Rich text tags allowed by Clone Hero
export const LYRICS_ALLOWED_TAGS = RichTextTags.Italics | RichTextTags.Bold |
    RichTextTags.Strikethrough | RichTextTags.Underline | RichTextTags.Superscript | RichTextTags.Subscript |
    RichTextTags.VerticalOffset | RichTextTags.Lowercase | RichTextTags.Uppercase | RichTextTags.SmallCaps |
    RichTextTags.CharSpace | RichTextTags.Color | RichTextTags.Monospace | RichTextTags.LineBreak;

const VOCALS_STRIP_SYMBOLS = [
    PITCH_SLIDE_SYMBOL, NONPITCHED_SYMBOL, NONPITCHED_LENIENT_SYMBOL, NONPITCHED_UNKNOWN_SYMBOL,
    RANGE_SHIFT_SYMBOL, STATIC_SHIFT_SYMBOL, HARMONY_HIDE_SYMBOL, '"',
];

const VOCALS_SYMBOL_REPLACEMENTS = [
    [LYRIC_JOIN_HYPHEN_SYMBOL, "-"],
    [JOINED_SYLLABLE_SYMBOL, "\u203F"],
    [SPACE_ESCAPE_SYMBOL, " "],
];

function replaceSymbols(text, strip, replacements) {
    let out = "";
    for (const ch of text) {
        if (strip.includes(ch)) continue;
        const rep = replacements.find((r) => r[0] === ch);
        out += rep ? rep[1] : ch;
    }
    return out;
}

// The words over vocal notes: every tag removed, then the symbols.
export function stripForVocals(lyric) {
    return replaceSymbols(stripRichTextTags(lyric), VOCALS_STRIP_SYMBOLS, VOCALS_SYMBOL_REPLACEMENTS);
}

// The lyrics track: tags Clone Hero doesn't allow are removed, and the symbols are dealt with
// around the tags that stay, so the "/" of "</b>" is left alone.
export function stripForLyrics(lyric) {
    lyric = stripRichTextTags(lyric, ~LYRICS_ALLOWED_TAGS & ALL_TAGS);
    lyric = replaceColorNames(lyric);

    let out = "";
    let remaining = lyric;
    for (;;) {
        const tagIndex = remaining.indexOf("<");
        if (tagIndex < 0) break;
        const closeIndex = remaining.indexOf(">", tagIndex);
        if (closeIndex < 0) break;
        out += replaceSymbols(remaining.slice(0, tagIndex), LYRICS_STRIP_SYMBOLS, LYRICS_SYMBOL_REPLACEMENTS);
        out += remaining.slice(tagIndex, closeIndex + 1);
        remaining = remaining.slice(closeIndex + 1);
    }
    return out + replaceSymbols(remaining, LYRICS_STRIP_SYMBOLS, LYRICS_SYMBOL_REPLACEMENTS);
}
