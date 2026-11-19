// Ported from YARG.Core Chart/Tracks/Lyrics/LyricSymbols.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).
// Not ported: the rich text handling (RichTextUtils.StripRichTextTags / ReplaceColorNames / the tag
// walk of StripForLyrics and StripForVocals' tag strip), so stripForLyrics only applies the symbol strip and
// replacement tables to the whole text. Nothing in the play path reads lyric text.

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

export function stripForLyrics(lyric) {
    let out = "";
    for (const ch of lyric) {
        if (LYRICS_STRIP_SYMBOLS.includes(ch)) continue;
        const rep = LYRICS_SYMBOL_REPLACEMENTS.find((r) => r[0] === ch);
        out += rep ? rep[1] : ch;
    }
    return out;
}
