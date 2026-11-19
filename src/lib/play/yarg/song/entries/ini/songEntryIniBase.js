// Ported from YARG.Core Song/Entries/Ini/SongEntry.IniBase.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).
// Only the .chart path of ScanChart/LoadChart is ported: it computes the LoaderSettings (hopo and sustain
// thresholds, tuning), the detected drums type and the available parts, which LoadChart turns into the
// ParseSettings. Not ported: MIDI and UltraStar, hashing, metadata, background/video/cover, song length from
// audio, the NoName / NoNotes rejections. A scan that throws (malformed chart, unhandled hopofreq) makes
// scanChart return null (the C# rejects the whole song); loadSongChart then falls back to defaults.

import * as R from "../../../io/textReader/yargTextReader.js";
import * as F from "../../../io/yargChartFileReader.js";
import { ChartEventType } from "../../../io/yargChartFileReader.js";
import { Difficulty, DifficultyMask, Instrument } from "../../../instrumentEnums.js";
import { DrumsType } from "../../../chart/parsingProperties.js";
import {
    createAvailableParts, finalizeDrums, parseDrumsType, LOADER_SETTINGS_DEFAULT,
} from "../songEntry.js";
import { IniModifierCollection, ModifierType } from "../../../io/ini/iniModifierCollection.js";

const GUITAR_FIVEFRET_MAX = 5;
const OPEN_NOTE = 7;

// Scans the text container; returns the resolution or null when the C# returns ScanUnexpected(InvalidResolution)
function parseDotChart(container, modifiers, parts, state) {
    if (state.drumsType !== DrumsType.FiveLane) {
        const proDrums = modifiers.extract("pro_drums", ModifierType.Bool);
        if (proDrums !== null && proDrums) {
            state.drumsType |= DrumsType.ProDrums;
            state.drumsType &= ~DrumsType.FourLane;
        }
    }

    let resolution = 192;
    if (F.validateTrack(container, F.HEADERTRACK)) {
        const chartMods = F.extractModifiers(container);
        const res = chartMods.extract("Resolution", ModifierType.Int64);
        if (res !== null) {
            resolution = res;
            if (resolution < 1) return null;
        }
        modifiers.union(chartMods);
    }

    while (F.isStartOfTrack(container)) {
        if (!traverseChartTrack(container, parts, state)) F.skipToNextTrack(container);
    }
    return resolution;
}

function traverseChartTrack(container, parts, state) {
    const found = F.validateInstrument(container);
    if (found === null) return false;
    const { instrument, difficulty } = found;
    switch (instrument) {
        case Instrument.FiveFretGuitar: return scanFiveFret(parts.fiveFretGuitar, container, difficulty);
        case Instrument.FiveFretBass: return scanFiveFret(parts.fiveFretBass, container, difficulty);
        case Instrument.FiveFretRhythm: return scanFiveFret(parts.fiveFretRhythm, container, difficulty);
        case Instrument.FiveFretCoopGuitar: return scanFiveFret(parts.fiveFretCoopGuitar, container, difficulty);
        case Instrument.Keys: return scanFiveFret(parts.keys, container, difficulty);
        case Instrument.SixFretGuitar: return scanSixFret(parts.sixFretGuitar, container, difficulty);
        case Instrument.SixFretBass: return scanSixFret(parts.sixFretBass, container, difficulty);
        case Instrument.SixFretRhythm: return scanSixFret(parts.sixFretRhythm, container, difficulty);
        case Instrument.SixFretCoopGuitar: return scanSixFret(parts.sixFretCoopGuitar, container, difficulty);
        case Instrument.FourLaneDrums: return scanDrums(parts.fourLaneDrums, state, container, difficulty);
        default: return false;
    }
}

function scanFiveFret(part, container, difficulty) {
    if (part.hasDifficulty(difficulty)) return false;

    const ev = F.createDotChartEvent();
    while (F.tryParseEvent(container, ev)) {
        if (ev.type === ChartEventType.Note) {
            const lane = F.extractWithWhitespace(container, "uint");
            F.extract(container, "ulong");
            if (lane < GUITAR_FIVEFRET_MAX || lane === OPEN_NOTE) {
                part.activateDifficulty(difficulty);
                return false;
            }
        }
    }
    return true;
}

function scanSixFret(part, container, difficulty) {
    const SIX_FRET_BLACK1 = 8;
    if (part.hasDifficulty(difficulty)) return false;

    const ev = F.createDotChartEvent();
    while (F.tryParseEvent(container, ev)) {
        if (ev.type === ChartEventType.Note) {
            const lane = F.extractWithWhitespace(container, "uint");
            F.extract(container, "ulong");
            if (lane < GUITAR_FIVEFRET_MAX || lane === SIX_FRET_BLACK1 || lane === OPEN_NOTE) {
                part.activateDifficulty(difficulty);
                return false;
            }
        }
    }
    return true;
}

function scanDrums(part, state, container, difficulty) {
    const YELLOW_CYMBAL = 66;
    const GREEN_CYMBAL = 68;
    const DOUBLE_BASS_MODIFIER = 32;

    const diffMask = 1 << difficulty;
    if ((part.difficulties & diffMask) > DifficultyMask.None) return false;

    let requiredMask = diffMask;
    if (difficulty === Difficulty.Expert) requiredMask |= DifficultyMask.ExpertPlus;

    const ev = F.createDotChartEvent();
    while (F.tryParseEvent(container, ev)) {
        if (ev.type === ChartEventType.Note) {
            const lane = F.extractWithWhitespace(container, "uint");
            F.extract(container, "ulong");

            if (lane <= 4) {
                part.activateDifficulty(difficulty);
            } else if (lane === 5) {
                if (state.drumsType >= DrumsType.FiveLane) {
                    state.drumsType = DrumsType.FiveLane;
                    part.activateDifficulty(difficulty);
                }
            } else if (YELLOW_CYMBAL <= lane && lane <= GREEN_CYMBAL) {
                if (state.drumsType !== DrumsType.FiveLane) state.drumsType = DrumsType.ProDrums;
            } else if (lane === DOUBLE_BASS_MODIFIER) {
                if (difficulty === Difficulty.Expert) part.activateDifficulty(Difficulty.ExpertPlus);
            }

            if ((part.difficulties & requiredMask) === requiredMask &&
                (state.drumsType === DrumsType.ProDrums || state.drumsType === DrumsType.FiveLane)) {
                return false;
            }
        }
    }
    return true;
}

function makeContainer(bytes) {
    const byteContainer = R.tryUTF8(bytes);
    if (byteContainer !== null) return byteContainer;
    const chars = R.tryUTF16Cast(bytes);
    if (chars !== null) return R.createUTF16Container(chars);
    return R.createUTF32Container(R.castUTF32(bytes));
}

// ScanChart for ChartFormat.Chart. `modifiers` is the song.ini [song] collection (an empty one when
// there is no song.ini). Returns { resolution, settings, parts, drumsType } or null when the scan fails.
export function scanChart(chartBytes, modifiers = new IniModifierCollection()) {
    try {
        const settings = { ...LOADER_SETTINGS_DEFAULT };
        const parts = createAvailableParts();

        const state = { drumsType: DrumsType.FourOrFive };
        const fiveLane = modifiers.extract("five_lane_drums", ModifierType.Bool);
        if (fiveLane !== null) state.drumsType = fiveLane ? DrumsType.FiveLane : DrumsType.FourLane;

        const container = makeContainer(chartBytes);
        const resolution = parseDotChart(container, modifiers, parts, state);
        if (resolution === null) return null;

        finalizeDrums(parts, state.drumsType);

        const tuning = modifiers.extract("tuning_offset_cents", ModifierType.Int16);
        if (tuning !== null) settings.tuningOffsetCents = tuning;

        const hopoFrequency = modifiers.extract("hopo_frequency", ModifierType.Int64);
        if (hopoFrequency !== null) settings.hopoThreshold = hopoFrequency;
        if (hopoFrequency === null || settings.hopoThreshold <= 0) {
            const eighthNoteHopo = modifiers.extract("eighthnote_hopo", ModifierType.Bool);
            if (eighthNoteHopo !== null) {
                settings.hopoThreshold = Math.trunc(resolution / (eighthNoteHopo ? 2 : 3));
            } else {
                const hopoFreq = modifiers.extract("hopofreq", ModifierType.Int32);
                if (hopoFreq !== null) {
                    let denominator;
                    switch (hopoFreq) {
                        case 0: denominator = 24; break;
                        case 1: denominator = 16; break;
                        case 2: denominator = 12; break;
                        case 3: denominator = 8; break;
                        case 4: denominator = 6; break;
                        case 5: denominator = 4; break;
                        default: throw new Error(`Unhandled hopofreq value ${hopoFreq}!`);
                    }
                    settings.hopoThreshold = Math.trunc((4 * resolution) / denominator);
                } else {
                    settings.hopoThreshold = Math.trunc(resolution / 3);
                }
            }

            // const float DEFAULT_RESOLUTION = 192; (long) (resolution / DEFAULT_RESOLUTION)
            settings.hopoThreshold += Math.trunc(Math.fround(Math.fround(resolution) / 192));
        }

        const sustain = modifiers.extract("sustain_cutoff_threshold", ModifierType.Int64);
        // A failed Extract writes zero into the out parameter; for .chart nothing else touches it
        // (the `!= ChartFormat.Chart` branch sets resolution / 3 for MIDI only).
        settings.sustainCutoffThreshold = sustain !== null ? sustain : 0;

        return { resolution, settings, parts, drumsType: state.drumsType, hasName: modifiers.contains("name") };
    } catch {
        return null;
    }
}

// The ParseSettings of IniSubEntry.LoadChart for a .chart
export function chartParseSettings(settings, parts) {
    return {
        hopoThreshold: settings.hopoThreshold,
        sustainCutoffThreshold: settings.sustainCutoffThreshold,
        starPowerNote: settings.overdiveMidiNote,
        tuningOffsetCents: settings.tuningOffsetCents,
        drumsType: parseDrumsType(parts),
        chordHopoCancellation: false,
    };
}
