// Ported from YARG.Core's Moonscraper chart parser IO/Chart/ChartReader.cs and ChartReader.ProcessLists.cs
// (BSD-3-Clause, Alexander Ong).
//
// Differences from the C#:
// - ReadFromFile is not ported (the loader is given text). readFromText(settings, text) mutates the
//   `settings` object it is given, standing in for `ref ParseSettings` (the settings are only written
//   back after a track loads without throwing, as in the C#). The one-argument ReadFromText overload
//   (defaults to ParseSettings.Default_Chart) is readFromTextDefault.
// - The logger is replaced by chartReaderStats counters (skipped lines, failed tracks, last errors).
// - The dictionaries of per-note-number processing functions are switch statements; the closures that
//   the C# appends to postNotesAddedProcessList are kept as closures, in the same order.

import { MoonSong } from "../../moonSong.js";
import { MoonNote } from "../../events/moonNote.js";
import { MoonPhrase } from "../../events/moonPhrase.js";
import { MoonText } from "../../events/moonText.js";
import { MoonChart } from "../../moonChart.js";
import { pushNote, findObjectsAtPosition } from "../../songObjectHelper.js";
import { ChartIOHelper } from "./chartIOHelper.js";
import { NoteFlagPriority } from "../noteFlagPriority.js";
import { DrumsType, ParseSettings, SETTING_DEFAULT, cloneParseSettings } from "../../../chart/parsingProperties.js";
import { TextEvents, normalizeTextEvent, tryParseSectionEvent } from "../../../parsing/textEvents.js";
import { splitOnce, splitOnceTrimmed, splitTrimmedAscii } from "../../../utility/spanSplitter.js";
import { dotNetTrim, trimChar, trimOnce } from "../../../extensions/stringExtensions.js";
import { doubleToUInt } from "../../../utility/numeric.js";

const DEFAULT_RESOLUTION = 192;

// Stand-in for the YargLogger calls: bad lines and bad tracks are skipped silently in the C#.
export const chartReaderStats = {
    skippedLines: 0,
    failedTracks: 0,
    errors: [],
    reset() {
        this.skippedLines = 0;
        this.failedTracks = 0;
        this.errors.length = 0;
    },
};

function logError(message, e) {
    if (chartReaderStats.errors.length < 50) chartReaderStats.errors.push(`${message} :: ${e && e.message}`);
}

// ---- Utility ----

// FastInt32Parse: int arithmetic with wrap-around, no validation of the characters.
function fastInt32Parse(text) {
    let value = 0;
    for (let i = 0; i < text.length; i++) {
        value = (Math.imul(value, 10) + (text.charCodeAt(i) - 48)) | 0;
    }
    return value;
}

// GetNextWord: buffer.SplitOnceTrimmed(' ', out remaining); the remaining text is in splitOnce.remaining.
function getNextWord(buffer) {
    return splitOnceTrimmed(buffer, " ");
}

// ---- Entry points ----

export function readFromTextDefault(chartText) {
    const settings = ParseSettings.Default_Chart;
    return readFromText(settings, chartText);
}

export function readFromText(settings, chartText) {
    const state = { index: 0 };

    function expectSection(name) {
        const section = getNextSection(chartText, state);
        if (section === null) throw new Error(`Required section [${name}] is missing!`);
        if (section.sectionName !== name) {
            throw new Error(`Invalid section ordering! Expected [${name}], found [${section.sectionName}]`);
        }
        return section.sectionBody;
    }

    let sectionBody = expectSection(ChartIOHelper.SECTION_SONG);
    const song = submitDataSong(sectionBody);

    const THRESHOLD_AT_DEFAULT = 65;
    song.hopoThreshold = settings.hopoThreshold > SETTING_DEFAULT
        ? settings.hopoThreshold >>> 0
        : Math.trunc((Math.imul(song.resolution, THRESHOLD_AT_DEFAULT) >>> 0) / DEFAULT_RESOLUTION);

    sectionBody = expectSection(ChartIOHelper.SECTION_SYNC_TRACK);
    submitDataSync(song, sectionBody);

    let section;
    while ((section = getNextSection(chartText, state)) !== null) {
        submitChartData(settings, song, section.sectionName, section.sectionBody);
    }

    return song;
}

function getLineCount(chartText, endIndex) {
    let count = 0;
    let index = 0;
    while ((index = chartText.indexOf("\n", index)) >= 0 && index < endIndex) {
        count++;
        index++;
    }
    return count;
}

// Returns {sectionName, sectionBody} or null; advances state.index.
function getNextSection(chartText, state) {
    let index = state.index;
    if (index >= chartText.length) return null;

    // `search` is chartText[base..]
    let base = index;
    let nameStartIndex;
    while (true) {
        const rawStart = chartText.indexOf("[", base);
        if (rawStart < 0) return null;
        nameStartIndex = rawStart - base;

        let test = nameStartIndex++;
        while (test > 0) {
            --test;
            const c = chartText.charCodeAt(base + test);
            if (c > 32 || c === 10) break;
        }

        index += nameStartIndex;
        const curr = chartText.charCodeAt(base + test);
        base += nameStartIndex;
        if (test === 0 || curr === 10) break;
    }

    const nameEndIndexRaw = chartText.indexOf("]", base);
    if (nameEndIndexRaw < 0) {
        throw new Error(`Missing end bracket for section name on line ${getLineCount(chartText, index)}!`);
    }
    let nameEndIndex = nameEndIndexRaw - base;
    const sectionName = chartText.substring(base, base + nameEndIndex++);
    base += nameEndIndex;
    index += nameEndIndex;

    if (sectionName.indexOf("\r") >= 0 || sectionName.indexOf("\n") >= 0) {
        throw new Error(`Section name on ${getLineCount(chartText, index)} spans across multiple lines!`);
    }

    const sectionStartRaw = chartText.indexOf("{", base);
    if (sectionStartRaw < 0) {
        throw new Error(`Missing section body for section [${sectionName}]! (starting on line ${getLineCount(chartText, index)})`);
    }
    let sectionStartIndex = sectionStartRaw - base;
    ++sectionStartIndex;
    base += sectionStartIndex;
    index += sectionStartIndex;

    let sectionEndIndex = 0;
    while (true) {
        const endRaw = chartText.indexOf("}", base + sectionEndIndex);
        if (endRaw < 0) {
            throw new Error(`Missing body end bracket for section [${sectionName}]! (starting on line ${getLineCount(chartText, index + sectionEndIndex)})`);
        }
        const sectionEndOffset = endRaw - (base + sectionEndIndex);

        let test = sectionEndIndex + sectionEndOffset;
        while (test > sectionEndIndex) {
            --test;
            const c = chartText.charCodeAt(base + test);
            if (c > 32 || c === 10) break;
        }

        sectionEndIndex += sectionEndOffset;
        if (test === 0 || chartText.charCodeAt(base + test) === 10) break;

        ++sectionEndIndex;
    }

    const sectionBody = splitTrimmedAscii(chartText.substring(base, base + sectionEndIndex), "\n");
    index += sectionEndIndex + 1;
    state.index = index;
    return { sectionName, sectionBody };
}

function submitChartData(settings, song, sectionName, sectionLines) {
    if (sectionName === ChartIOHelper.SECTION_EVENTS) {
        submitDataGlobals(song, sectionLines);
        return;
    }

    for (const [diffName, difficulty] of ChartIOHelper.TrackNameToTrackDifficultyLookup) {
        if (!sectionName.startsWith(diffName)) continue;

        for (const [instrumentName, instrument] of ChartIOHelper.InstrumentStrToEnumLookup) {
            if (!sectionName.endsWith(instrumentName)) continue;
            loadChart(settings, song, sectionLines, instrument, difficulty);
            break;
        }
        break;
    }
}

function submitDataSong(sectionLines) {
    let resolution = DEFAULT_RESOLUTION;
    for (const line of sectionLines) {
        const key = splitOnceTrimmed(line, "=");
        let value = splitOnce.remaining;
        value = trimChar(value, '"');

        if (key === "Resolution") {
            resolution = fastInt32Parse(value) >>> 0;
            break;
        }
    }
    return new MoonSong(resolution);
}

function submitDataSync(song, sectionLines) {
    let prevTick = 0;
    for (const _line of sectionLines) {
        const line = dotNetTrim(_line);
        if (line.length === 0) continue;

        try {
            const tickText = splitOnceTrimmed(line, "=");
            let remaining = splitOnce.remaining;
            const tick = fastInt32Parse(tickText) >>> 0;
            if (prevTick > tick) throw new Error("Tick value not in ascending order");
            prevTick = tick;

            const typeCode = getNextWord(remaining);
            remaining = splitOnce.remaining;
            if (typeCode === "B") {
                const tempoText = getNextWord(remaining);
                remaining = splitOnce.remaining;
                const tempo = fastInt32Parse(tempoText) >>> 0;
                song.addTempo(tempo / 1000.0, tick);
            } else if (typeCode === "TS") {
                const numeratorText = getNextWord(remaining);
                remaining = splitOnce.remaining;
                const numerator = fastInt32Parse(numeratorText) >>> 0;

                const denominatorText = getNextWord(remaining);
                remaining = splitOnce.remaining;
                const denominator = denominatorText.length === 0 ? 2 : fastInt32Parse(denominatorText) >>> 0;

                song.addTimeSignature(numerator, doubleToUInt(Math.pow(2, denominator)), tick);
            } else if (typeCode === "A") {
                // Anchors are ignored
            }
            // else: unrecognized type code (warning only)
        } catch (e) {
            chartReaderStats.skippedLines++;
            logError(`Error parsing .chart sync line '${line}'`, e);
        }
    }
}

function submitDataGlobals(song, sectionLines) {
    let prevTick = 0;
    for (const _line of sectionLines) {
        const line = dotNetTrim(_line);
        if (line.length === 0) continue;

        try {
            const tickText = splitOnceTrimmed(line, "=");
            let remaining = splitOnce.remaining;
            const tick = fastInt32Parse(tickText) >>> 0;
            if (prevTick > tick) throw new Error("Tick value not in ascending order");
            prevTick = tick;

            const typeCodeText = getNextWord(remaining);
            remaining = splitOnce.remaining;
            if (typeCodeText.length === 0) throw new Error("IndexOutOfRangeException");
            if (typeCodeText[0] === "E") {
                const eventText = normalizeTextEvent(dotNetTrim(trimOnce(remaining, '"')));
                const sectionName = tryParseSectionEvent(eventText);
                if (sectionName !== null) {
                    song.addSection(new MoonText(sectionName, tick));
                } else {
                    song.addText(new MoonText(eventText, tick));
                }
            }
            // else: unrecognized type code (warning only)
        } catch (e) {
            chartReaderStats.skippedLines++;
            logError(`Error parsing .chart events line '${line}'`, e);
        }
    }
}

function loadChart(settings, song, sectionLines, instrument, difficulty) {
    const chart = song.getChart(instrument, difficulty);
    const gameMode = chart.gameMode;

    const postNotesAddedProcessList = getInitialPostProcessList(gameMode);
    const processParams = {
        chart,
        settings: cloneParseSettings(settings), // struct copy
        noteEvent: null,
        postNotesAddedProcessList,
    };

    // throws for game modes without a process map (never happens for the instruments in the lookup)
    getNoteProcessDict(gameMode);

    try {
        let prevTick = 0;
        for (const line of sectionLines) {
            try {
                const tickText = splitOnceTrimmed(line, "=");
                let remaining = splitOnce.remaining;
                const tick = fastInt32Parse(tickText) >>> 0;
                if (prevTick > tick) throw new Error("Tick value not in ascending order");
                prevTick = tick;

                const word = getNextWord(remaining);
                remaining = splitOnce.remaining;
                if (word.length === 0) throw new Error("IndexOutOfRangeException");
                const typeCode = word[0];

                switch (typeCode) {
                    case "N": {
                        const noteTypeText = getNextWord(remaining);
                        remaining = splitOnce.remaining;
                        const noteType = fastInt32Parse(noteTypeText);

                        const noteLengthText = getNextWord(remaining);
                        remaining = splitOnce.remaining;
                        const noteLength = fastInt32Parse(noteLengthText) >>> 0;

                        processParams.noteEvent = { tick, noteNumber: noteType, length: noteLength };
                        processNoteNumber(gameMode, processParams, noteType);
                        break;
                    }
                    case "S": {
                        const phraseTypeText = getNextWord(remaining);
                        remaining = splitOnce.remaining;
                        const phraseType = fastInt32Parse(phraseTypeText);

                        const phraseLengthText = getNextWord(remaining);
                        remaining = splitOnce.remaining;
                        const phraseLength = fastInt32Parse(phraseLengthText) >>> 0;

                        processParams.noteEvent = { tick, noteNumber: phraseType, length: phraseLength };
                        processPhraseNumber(gameMode, processParams, phraseType);
                        break;
                    }
                    case "E": {
                        const eventText = normalizeTextEvent(trimOnce(remaining, '"'));
                        chart.add(new MoonText(eventText, tick));
                        break;
                    }
                    default:
                        // unrecognized type code (warning only)
                        break;
                }
            } catch (e) {
                chartReaderStats.skippedLines++;
                logError(`Error parsing .chart line '${line}'`, e);
            }
        }

        // The list can grow while it is walked? No: closures are only added while reading lines.
        for (const fn of postNotesAddedProcessList) fn(processParams);

        // settings = processParams.settings
        Object.assign(settings, processParams.settings);
    } catch (e) {
        chartReaderStats.failedTracks++;
        logError(`Error parsing .chart section for ${difficulty} ${instrument}`, e);
        chart.clear();
    }
}

// ---- Note processing ----

function processNoteOnEventAsNote(p, ingameFret, defaultFlags = MoonNote.Flags.None) {
    const chart = p.chart;
    const noteEvent = p.noteEvent;
    const tick = noteEvent.tick;
    let sus = noteEvent.length;
    if (sus < p.settings.sustainCutoffThreshold) sus = 0;

    const newMoonNote = new MoonNote(tick, ingameFret, sus, defaultFlags);
    pushNote(newMoonNote, chart.notes);
}

function processNoteOnEventAsSpecialPhrase(p, type) {
    const noteEvent = p.noteEvent;
    const newPhrase = new MoonPhrase(noteEvent.tick, noteEvent.length, type);
    p.chart.add(newPhrase);
}

function processNoteOnEventAsChordFlag(p, flagData) {
    const flagEvent = p.noteEvent;
    p.postNotesAddedProcessList.push((processParams) => {
        processNoteOnEventAsChordFlagPostDelay(processParams, flagEvent, flagData);
    });
}

function processNoteOnEventAsChordFlagPostDelay(p, noteEvent, flagData) {
    const chart = p.chart;
    const { startIndex, length } = findObjectsAtPosition(noteEvent.tick, chart.notes);
    if (length > 0) groupAddFlags(chart.notes, flagData, startIndex, length);
}

function processNoteOnEventAsNoteFlagToggle(p, rawNote, flagData) {
    const flagEvent = p.noteEvent;
    p.postNotesAddedProcessList.push((processParams) => {
        processNoteOnEventAsNoteFlagTogglePostDelay(processParams, rawNote, flagEvent, flagData);
    });
}

function processNoteOnEventAsNoteFlagTogglePostDelay(p, rawNote, noteEvent, flagData) {
    const chart = p.chart;
    const { startIndex, length } = findObjectsAtPosition(noteEvent.tick, chart.notes);
    if (length > 0) {
        for (let i = startIndex; i < startIndex + length; ++i) {
            const note = chart.notes[i];
            if (note.rawNote === rawNote) tryAddNoteFlags(note, flagData);
        }
    }
}

function groupAddFlags(notes, flagData, index, length) {
    for (let i = index; i < index + length; ++i) tryAddNoteFlags(notes[i], flagData);
}

function tryAddNoteFlags(note, flagData) {
    flagData.tryApplyToNote(note); // blocked flags are only logged in the C#
}

// GuitarChartNoteNumberToProcessFnMap / GhlChartNoteNumberToProcessFnMap / DrumsChartNoteNumberToProcessFnMap
function processNoteNumber(gameMode, p, noteType) {
    const G = MoonChart.GameMode;
    if (gameMode === G.Guitar) {
        const fret = ChartIOHelper.GuitarNoteNumLookup.get(noteType);
        if (fret !== undefined) { processNoteOnEventAsNote(p, fret); return; }
        if (noteType === 5) processNoteOnEventAsChordFlag(p, NoteFlagPriority.Forced);
        else if (noteType === 6) processNoteOnEventAsChordFlag(p, NoteFlagPriority.Tap);
    } else if (gameMode === G.GHLGuitar) {
        const fret = ChartIOHelper.GhlNoteNumLookup.get(noteType);
        if (fret !== undefined) { processNoteOnEventAsNote(p, fret); return; }
        if (noteType === 5) processNoteOnEventAsChordFlag(p, NoteFlagPriority.Forced);
        else if (noteType === 6) processNoteOnEventAsChordFlag(p, NoteFlagPriority.Tap);
    } else if (gameMode === G.Drums) {
        const D = MoonNote.DrumPad;
        const H = ChartIOHelper;
        if (noteType >= 0 && noteType <= 5) {
            processNoteOnEventAsNote(p, ChartIOHelper.DrumNoteNumLookup.get(noteType));
        } else if (noteType === H.NOTE_OFFSET_INSTRUMENT_PLUS) {
            processNoteOnEventAsNote(p, D.Kick, MoonNote.Flags.DoubleKick);
        } else if (noteType === H.NOTE_OFFSET_PRO_DRUMS + 2) {
            processNoteOnEventAsNoteFlagToggle(p, D.Yellow, NoteFlagPriority.Cymbal);
        } else if (noteType === H.NOTE_OFFSET_PRO_DRUMS + 3) {
            processNoteOnEventAsNoteFlagToggle(p, D.Blue, NoteFlagPriority.Cymbal);
        } else if (noteType === H.NOTE_OFFSET_PRO_DRUMS + 4) {
            processNoteOnEventAsNoteFlagToggle(p, D.Orange, NoteFlagPriority.Cymbal);
        } else if (noteType >= H.NOTE_OFFSET_DRUMS_ACCENT + 1 && noteType <= H.NOTE_OFFSET_DRUMS_ACCENT + 5) {
            processNoteOnEventAsNoteFlagToggle(p, noteType - H.NOTE_OFFSET_DRUMS_ACCENT, NoteFlagPriority.Accent);
        } else if (noteType >= H.NOTE_OFFSET_DRUMS_GHOST + 1 && noteType <= H.NOTE_OFFSET_DRUMS_GHOST + 5) {
            processNoteOnEventAsNoteFlagToggle(p, noteType - H.NOTE_OFFSET_DRUMS_GHOST, NoteFlagPriority.Ghost);
        }
    } else {
        throw new Error(`No process map for game mode ${gameMode}!`);
    }
}

function processPhraseNumber(gameMode, p, phraseType) {
    const G = MoonChart.GameMode;
    const T = MoonPhrase.Type;
    const H = ChartIOHelper;
    if (gameMode !== G.Guitar && gameMode !== G.GHLGuitar && gameMode !== G.Drums) {
        throw new Error(`No process map for game mode ${gameMode}!`);
    }

    if (phraseType === H.PHRASE_VERSUS_PLAYER_1) processNoteOnEventAsSpecialPhrase(p, T.Versus_Player1);
    else if (phraseType === H.PHRASE_VERSUS_PLAYER_2) processNoteOnEventAsSpecialPhrase(p, T.Versus_Player2);
    else if (phraseType === H.PHRASE_STARPOWER) processNoteOnEventAsSpecialPhrase(p, T.Starpower);
    else if (gameMode === G.Drums) {
        if (phraseType === H.PHRASE_DRUM_FILL) processNoteOnEventAsSpecialPhrase(p, T.ProDrums_Activation);
        else if (phraseType === H.PHRASE_TREMOLO_LANE) processNoteOnEventAsSpecialPhrase(p, T.TremoloLane);
        else if (phraseType === H.PHRASE_TRILL_LANE) processNoteOnEventAsSpecialPhrase(p, T.TrillLane);
        else if (phraseType === H.PHRASE_KICK_LANE) processNoteOnEventAsSpecialPhrase(p, T.ProDrums_KickLane);
    }
}

function getNoteProcessDict(gameMode) {
    const G = MoonChart.GameMode;
    if (gameMode !== G.Guitar && gameMode !== G.GHLGuitar && gameMode !== G.Drums) {
        throw new Error(`No process map for game mode ${gameMode}!`);
    }
}

function getInitialPostProcessList(gameMode) {
    const G = MoonChart.GameMode;
    switch (gameMode) {
        case G.Guitar: return [convertSoloEvents];
        case G.GHLGuitar: return [convertSoloEvents];
        case G.Drums: return [convertSoloEvents, disambiguateDrumsType];
        default: throw new Error(`No process list for game mode ${gameMode}!`);
    }
}

function convertSoloEvents(p) {
    const chart = p.chart;

    let startTick = 4294967295;
    let nextStartTick = 4294967295;
    let insertIndex = 0;
    for (let i = 0; i < chart.events.length; i++) {
        const ev = chart.events[i];
        if (ev.text === TextEvents.SOLO_START) {
            if (startTick === 4294967295) {
                startTick = ev.tick;
            } else {
                nextStartTick = ev.tick;
            }
        } else if (ev.text === TextEvents.SOLO_END) {
            if (startTick === 4294967295) continue;

            if (nextStartTick !== ev.tick) {
                chart.insert(new MoonPhrase(startTick, (ev.tick - startTick) >>> 0, MoonPhrase.Type.Solo));
                startTick = 4294967295;
            } else {
                chart.insert(new MoonPhrase(startTick, (ev.tick - startTick) >>> 0, MoonPhrase.Type.Solo));
                startTick = nextStartTick;
                nextStartTick = 4294967295;
            }
        } else {
            if (insertIndex !== i) chart.events[insertIndex] = ev;
            ++insertIndex;
        }
    }

    chart.events.splice(insertIndex, chart.events.length - insertIndex);
}

// Chart-file variant: runs before the cymbal/accent toggles are applied (they are post-delay closures
// appended after this function in the list), as in the C#.
function disambiguateDrumsType(p) {
    if (p.settings.drumsType !== DrumsType.Unknown) return;

    for (const note of p.chart.notes) {
        if ((note.flags & MoonNote.Flags.ProDrums_Cymbal) !== 0) {
            p.settings.drumsType = DrumsType.FourLane;
            return;
        }
        if (note.rawNote === MoonNote.DrumPad.Green) {
            p.settings.drumsType = DrumsType.FiveLane;
            return;
        }
    }
    p.settings.drumsType = DrumsType.FourLane;
}
