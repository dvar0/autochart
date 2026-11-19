// Ported from YARG.Core IO/YARGChartFileReader.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).
// This is the scan-time reader (the playable chart is read by the Moonscraper chart reader).
// Overloads: ValidateInstrument(out instrument, out difficulty) returns { instrument, difficulty } or null;
// DotChartEvent is a plain { position, type } object that tryParseEvent updates (the C# `ref`).
// Extract/ExtractWithWhitespace throw like the C# when the number cannot be read.
// NOTETRACKS keeps only the five-fret/six-fret/drums instruments the scanner uses: the full C# list is
// the same set.

import * as R from "./textReader/yargTextReader.js";
import { Difficulty, Instrument } from "../instrumentEnums.js";
import { IniModifierCollection, ModifierType, outline } from "./ini/iniModifierCollection.js";

export const ChartEventType = Object.freeze({
    Bpm: 0,
    Time_Sig: 1,
    Anchor: 2,
    Text: 3,
    Note: 4,
    Special: 5,
    Unknown: 255,
});

export const HEADERTRACK = "[Song]";
export const SYNCTRACK = "[SyncTrack]";
export const EVENTTRACK = "[Events]";

const DIFFICULTIES = [
    ["[Easy", Difficulty.Easy],
    ["[Medium", Difficulty.Medium],
    ["[Hard", Difficulty.Hard],
    ["[Expert", Difficulty.Expert],
];

const NOTETRACKS = [
    ["Single]", Instrument.FiveFretGuitar],
    ["DoubleGuitar]", Instrument.FiveFretCoopGuitar],
    ["DoubleBass]", Instrument.FiveFretBass],
    ["DoubleRhythm]", Instrument.FiveFretRhythm],
    ["Drums]", Instrument.FourLaneDrums],
    ["Keyboard]", Instrument.Keys],
    ["GHLGuitar]", Instrument.SixFretGuitar],
    ["GHLBass]", Instrument.SixFretBass],
    ["GHLRhythm]", Instrument.SixFretRhythm],
    ["GHLCoop]", Instrument.SixFretCoopGuitar],
];

const EVENTS = [
    ["B", ChartEventType.Bpm],
    ["TS", ChartEventType.Time_Sig],
    ["A", ChartEventType.Anchor],
    ["E", ChartEventType.Text],
    ["N", ChartEventType.Note],
    ["S", ChartEventType.Special],
];

export function isStartOfTrack(container) {
    return !container.isAtEnd() && container.get() === 91;
}

export function isStillCurrentTrack(container) {
    R.gotoNextLine(container);
    if (container.isAtEnd()) return false;

    if (container.get() === 125 /* '}' */) {
        R.gotoNextLine(container);
        return false;
    }
    return true;
}

export function skipToNextTrack(container) {
    if (R.skipLinesUntil(container, R.CLOSE_BRACE)) R.gotoNextLine(container);
}

export function validateTrack(container, track) {
    if (!doesStringMatch(container, track)) return false;
    R.gotoNextLine(container);
    return true;
}

// returns { instrument, difficulty } or null
export function validateInstrument(container) {
    const difficulty = validateDifficulty(container);
    if (difficulty !== null) {
        for (const [name, inst] of NOTETRACKS) {
            if (validateTrack(container, name)) return { instrument: inst, difficulty };
        }
    }
    return null;
}

export function createDotChartEvent() {
    return { position: 0, type: ChartEventType.Unknown };
}

export function tryParseEvent(container, ev) {
    if (!isStillCurrentTrack(container)) return false;

    const position = R.tryExtract(container, "long");
    if (position === null) throw new Error("Could not parse event position");
    if (position < ev.position) throw new Error(`.chart position out of order (previous: ${ev.position})`);
    ev.position = position;

    R.skipWhitespaceAndEquals(container);

    let length = 0;
    while (container.position + length < container.length) {
        const c = container.at(length);
        if (c < 65 || 90 < c) break;
        ++length;
    }

    ev.type = ChartEventType.Unknown;
    for (const [descriptor, type] of EVENTS) {
        if (length === descriptor.length) {
            let index = 0;
            while (index < length && container.at(index) === descriptor.charCodeAt(index)) ++index;
            if (index === descriptor.length) {
                ev.type = type;
                break;
            }
        }
    }

    container.position += length;
    if (ev.type !== ChartEventType.Unknown) R.skipWhitespace(container);
    return true;
}

export function extract(container, type) {
    const v = R.tryExtract(container, type);
    if (v === null) throw new Error("Could not extract " + type);
    return v;
}

export function extractWithWhitespace(container, type) {
    const v = R.tryExtractWithWhitespace(container, type);
    if (v === null) throw new Error("Could not extract " + type);
    return v;
}

export const CHART_MODIFIERS = {
    Album: outline("album", ModifierType.String),
    Artist: outline("artist", ModifierType.String),
    Charter: outline("charter", ModifierType.String),
    Difficulty: outline("diff_band", ModifierType.Int32),
    Genre: outline("genre", ModifierType.String),
    Name: outline("name", ModifierType.String),
    Offset: outline("delay_seconds", ModifierType.Double),
    PreviewEnd: outline("preview_end_seconds", ModifierType.Double),
    PreviewStart: outline("preview_start_seconds", ModifierType.Double),
    Resolution: outline("Resolution", ModifierType.Int64),
    Year: outline("year_chart", ModifierType.String),
};

export function extractModifiers(container) {
    const collection = new IniModifierCollection();
    while (isStillCurrentTrack(container)) {
        const name = R.extractModifierName(container);
        if (Object.prototype.hasOwnProperty.call(CHART_MODIFIERS, name)) {
            collection.add(container, CHART_MODIFIERS[name], true);
        }
    }
    return collection;
}

function validateDifficulty(container) {
    for (let diffIndex = 3; diffIndex >= 0; --diffIndex) {
        const [name, diff] = DIFFICULTIES[diffIndex];
        if (doesStringMatch(container, name)) {
            container.position += name.length;
            return diff;
        }
    }
    return null;
}

function doesStringMatch(container, str) {
    if (container.length - container.position < str.length) return false;
    let index = 0;
    while (index < str.length && container.at(index) === str.charCodeAt(index)) ++index;
    return index === str.length;
}
