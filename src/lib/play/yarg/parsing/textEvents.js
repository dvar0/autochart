// Ported from YARG.Core Parsing/TextEvents.cs and Parsing/TextEvents.Phrases.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).
// Overloads: NormalizeTextEvent(text) -> normalizeTextEvent; the `out bool hadBrackets` overload
// -> normalizeTextEventWithBrackets (returns {text, hadBrackets}). `out` parameters of the TryParse*
// functions are returned as objects, or null when the C# returns false.
// ReadOnlySpan<char>.StartsWith(string) is ordinal, as here.

import { Difficulty } from "../instrumentEnums.js";
import { trimAscii, dotNetTrim, dotNetTrimStart, trimStartChar } from "../extensions/stringExtensions.js";
import { tryAsciiToNumber } from "../extensions/characterExtensions.js";

export const DrumsMixConfiguration = Object.freeze({
    StereoKit: 0,
    NoStem: 0,
    MonoKickSnare_StereoKit: 1,
    MonoKick_StereoSnareKit: 2,
    StereoKickSnareKit: 3,
    MonoKick_StereoKit: 4,
    StereoKickSnareTomCymbal: 5,
});

export const DrumsMixSetting = Object.freeze({
    None: 0,
    DiscoFlip: 1,
    DiscoNoFlip: 2,
    Easy: 3,
    EasyNoKick: 4,
});

export const EliteDrumsSnareStemSetting = Object.freeze({
    Red: 0,
    Yellow: 1,
    Blue: 2,
    Green: 3,
});

export const CrowdState = Object.freeze({
    None: 0,
    Realtime: 1,
    Intense: 2,
    Normal: 3,
    Mellow: 4,
});

export const ClapState = Object.freeze({
    None: 0,
    Clap: 1,
    NoClap: 2,
});

export const TextEvents = Object.freeze({
    BIG_ROCK_ENDING_START: "coda",
    END_MARKER: "end",
    MUSIC_START: "music_start",
    MUSIC_END: "music_end",

    LYRIC_PREFIX: "lyric",
    LYRIC_PREFIX_WITH_SPACE: "lyric ",
    LYRIC_PHRASE_START: "phrase_start",
    LYRIC_PHRASE_END: "phrase_end",

    SOLO_START: "solo",
    SOLO_END: "soloend",

    CROWD_PREFIX: "crowd_",
    CROWD_CLAP: "crowd_clap",
    CROWD_NOCLAP: "crowd_noclap",
    CROWD_REALTIME: "crowd_realtime",
    CROWD_INTENSE: "crowd_intense",
    CROWD_MELLOW: "crowd_mellow",
    CROWD_NORMAL: "crowd_normal",
});

export function normalizeTextEventWithBrackets(text) {
    let startIndex = text.indexOf("[");
    const endIndex = text.indexOf("]");
    if (startIndex >= 0 && endIndex >= 0 && startIndex <= endIndex) {
        return { text: trimAscii(text.substring(++startIndex, endIndex)), hadBrackets: true };
    }
    return { text: trimAscii(text), hadBrackets: false };
}

export function normalizeTextEvent(text) {
    return normalizeTextEventWithBrackets(text).text;
}

function skipSpaceOrUnderscore(text) {
    return dotNetTrimStart(trimStartChar(text, "_"));
}

// Returns the section name, or null when the C# returns false.
export function tryParseSectionEvent(text) {
    const SECTION_PREFIX = "section";
    const PRC_PREFIX = "prc";
    if (text.startsWith(SECTION_PREFIX)) text = text.substring(SECTION_PREFIX.length);
    else if (text.startsWith(PRC_PREFIX)) text = text.substring(PRC_PREFIX.length);
    else return null;

    const name = dotNetTrim(trimStartChar(text, "_"));
    return name.length > 0 ? name : null;
}

// Returns {difficulty, config, setting}, or null when the C# returns false.
export function tryParseDrumsMixEvent(text) {
    const MIX_PREFIX = "mix";
    if (!text.startsWith(MIX_PREFIX)) return null;
    text = skipSpaceOrUnderscore(text.substring(MIX_PREFIX.length));
    if (text.length === 0) return null;

    const diffNumber = tryAsciiToNumber(text.charCodeAt(0));
    if (diffNumber < 0) return null;
    text = skipSpaceOrUnderscore(text.substring(1));

    let difficulty;
    switch (diffNumber) {
        case 3: difficulty = Difficulty.Expert; break;
        case 2: difficulty = Difficulty.Hard; break;
        case 1: difficulty = Difficulty.Medium; break;
        case 0: difficulty = Difficulty.Easy; break;
        default: return null;
    }

    const DRUMS_PREFIX = "drums";
    if (!text.startsWith(DRUMS_PREFIX)) return null;
    text = skipSpaceOrUnderscore(text.substring(DRUMS_PREFIX.length));
    if (text.length === 0) return null;

    const configNumber = tryAsciiToNumber(text.charCodeAt(0));
    if (configNumber < 0 || configNumber > 5) return null;
    text = skipSpaceOrUnderscore(text.substring(1));
    const config = configNumber;

    let setting;
    if (text === "d") setting = DrumsMixSetting.DiscoFlip;
    else if (text === "dnoflip") setting = DrumsMixSetting.DiscoNoFlip;
    else if (text === "easy") setting = DrumsMixSetting.Easy;
    else if (text === "easynokick") setting = DrumsMixSetting.EasyNoKick;
    else setting = DrumsMixSetting.None;

    return { difficulty, config, setting };
}

// Returns {setting, difficulty}, or null when the C# returns false.
export function tryParseEliteDrumsSnareStemEvent(text) {
    let difficulty = Difficulty.Expert;
    const MIX_PREFIX = "snare_stem";
    if (!text.startsWith(MIX_PREFIX)) return null;
    text = skipSpaceOrUnderscore(text.substring(MIX_PREFIX.length));
    if (text.length === 0) return null;

    const pad = tryAsciiToNumber(text.charCodeAt(0));
    if (pad < 0) return null;
    text = skipSpaceOrUnderscore(text.substring(1));

    let setting;
    switch (pad) {
        case 0: case 1: case 2: case 3: setting = pad; break;
        default: return null;
    }

    text = skipSpaceOrUnderscore(text);
    if (text.length === 0) return null;

    const diffNumber = tryAsciiToNumber(text.charCodeAt(0));
    if (diffNumber >= 0) {
        switch (diffNumber) {
            case 3: difficulty = Difficulty.Expert; break;
            case 2: difficulty = Difficulty.Hard; break;
            case 1: difficulty = Difficulty.Medium; break;
            case 0: difficulty = Difficulty.Easy; break;
            default: break;
        }
    }
    return { setting, difficulty };
}

// Returns the CrowdState, or null when the C# returns false.
export function tryParseCrowdEvent(text) {
    if (!text.startsWith(TextEvents.CROWD_PREFIX)) return null;
    switch (text) {
        case TextEvents.CROWD_REALTIME: return CrowdState.Realtime;
        case TextEvents.CROWD_INTENSE: return CrowdState.Intense;
        case TextEvents.CROWD_NORMAL: return CrowdState.Normal;
        case TextEvents.CROWD_MELLOW: return CrowdState.Mellow;
        default: return null;
    }
}

// Returns the ClapState, or null when the C# returns false.
export function tryParseClapEvent(text) {
    if (!text.startsWith(TextEvents.CROWD_PREFIX)) return null;
    if (text === TextEvents.CROWD_CLAP) return ClapState.Clap;
    if (text === TextEvents.CROWD_NOCLAP) return ClapState.NoClap;
    return null;
}

// ---- Text event to phrase conversion (TextEvents.Phrases.cs) ----
// `converter` is an object with startEvent, endEvent, addPhrase(startTick, endTick), addPhraseEvent(text, tick).
// `events` is a List<MoonText>; matching events are removed in place.

export function convertToPhrases(events, converter, maxTick) {
    const startEvent = converter.startEvent;
    const endEvent = converter.endEvent;

    const state = {
        currentTick: 0,
        startTick: null,
        start: false,
        end: false,
        pendingEvents: [],
    };

    for (let i = 0; i < events.length; i++) {
        const textEv = events[i];
        const tick = textEv.tick;
        const text = textEv.text;

        if (tick !== state.currentTick) {
            processPhraseEvents(converter, state);
            state.currentTick = tick;
            state.start = state.end = false;
        }

        if (text === startEvent) {
            events.splice(i, 1);
            i--;
            state.start = true;
        } else if (text === endEvent) {
            events.splice(i, 1);
            i--;
            state.end = true;
        } else {
            state.pendingEvents.push(text);
        }
    }

    if (state.start && !state.end) {
        state.end = true;
        state.currentTick = (maxTick + 1) >>> 0;
    }

    if (state.end) processPhraseEvents(converter, state);
}

function processPhraseEvents(converter, state) {
    if (!state.start) {
        if (state.startTick == null) {
            state.pendingEvents.length = 0;
        } else {
            flushPendingEvents(converter, state);
        }
    }

    if (state.start !== state.end) {
        if (state.startTick == null) {
            state.startTick = state.currentTick;
        } else {
            converter.addPhrase(state.startTick, state.currentTick);
            state.startTick = state.start ? state.currentTick : null;
        }
    } else if (state.start && state.end) {
        if (state.startTick == null) {
            converter.addPhrase(state.currentTick, state.currentTick);
        } else {
            converter.addPhrase(state.startTick, state.currentTick);
            state.startTick = state.currentTick;
        }
    }

    if (state.startTick != null && state.start) flushPendingEvents(converter, state);
}

function flushPendingEvents(converter, state) {
    for (const pending of state.pendingEvents) {
        converter.addPhraseEvent(pending, state.currentTick);
    }
    state.pendingEvents.length = 0;
}
