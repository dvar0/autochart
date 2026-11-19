// Ported from YARG.Core Chart/SongChart.cs and SongChart.AutoGeneration.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).
//
// Only the .chart-relevant parts exist: the 5-fret, 6-fret and drums tracks and the lyrics track (which takes
// part in GetLastTick / GetStartTime and friends, as in the C#). Vocals, harmony, venue, elite drums, pro guitar,
// pro keys, lipsync, singer preference, milo loading, censorship and the UltraStar partial are not ported
// (empty in a .chart song), so they do not take part.
// The loader interface is the MoonSongLoader class; `new SongChart(loader)` is the internal ctor,
// `new SongChart(resolution)` is spelled SongChart.withResolution(resolution).
// TryGetDifficulty / TryGetFiveFretDifficulty return the track or null.

import { LyricsTrack } from "./tracks/lyrics/lyricsTrack.js";
import { Instrument, Difficulty } from "../instrumentEnums.js";
import { InstrumentTrack } from "./tracks/instrumentTrack.js";
import { SyncTrack } from "./sync/syncTrack.js";
import { BeatlineType } from "./sync/beatline.js";
import { Phrase, PhraseType } from "./events/phrase.js";
import { Section } from "./events/section.js";
import { RangeShift } from "./events/rangeShift.js";
import { CrowdEvent, CrowdEventType } from "./events/crowdEvent.js";
import { NoteFlags } from "./notes/note.js";
import { DrumNoteFlags, FourLaneDrumPad, FiveLaneDrumPad } from "./notes/drumNote.js";
import * as CE from "./events/chartEventExtensions.js";
import { MoonSongLoader } from "./loaders/moonSong/moonSongLoader.js";
import {
    TextEvents, CrowdState, ClapState, tryParseCrowdEvent, tryParseClapEvent,
} from "../parsing/textEvents.js";
import { doubleToUInt } from "../utility/numeric.js";

// .NET int.TryParse with the default NumberStyles.Integer; returns the number or null
function tryParseInt32(s) {
    if (!/^[ \t\n\v\f\r]*[+-]?[0-9]+[ \t\n\v\f\r]*$/.test(s)) return null;
    const v = Number.parseInt(s.trim(), 10);
    if (v < -2147483648 || v > 2147483647) return null;
    return v;
}

const ALL_DIFFICULTIES = [
    Difficulty.Beginner, Difficulty.Easy, Difficulty.Medium, Difficulty.Hard, Difficulty.Expert,
    Difficulty.ExpertPlus,
];

export class SongChart {
    constructor(loader) {
        this.globalEvents = [];
        this.sections = [];
        this.crowdEvents = [];
        this.syncTrack = null;

        this.fiveFretGuitar = new InstrumentTrack(Instrument.FiveFretGuitar);
        this.fiveFretCoop = new InstrumentTrack(Instrument.FiveFretCoopGuitar);
        this.fiveFretRhythm = new InstrumentTrack(Instrument.FiveFretRhythm);
        this.fiveFretBass = new InstrumentTrack(Instrument.FiveFretBass);
        this.keys = new InstrumentTrack(Instrument.Keys);

        this.sixFretGuitar = new InstrumentTrack(Instrument.SixFretGuitar);
        this.sixFretCoop = new InstrumentTrack(Instrument.SixFretCoopGuitar);
        this.sixFretRhythm = new InstrumentTrack(Instrument.SixFretRhythm);
        this.sixFretBass = new InstrumentTrack(Instrument.SixFretBass);

        this.fourLaneDrums = new InstrumentTrack(Instrument.FourLaneDrums);
        this.proDrums = new InstrumentTrack(Instrument.ProDrums);
        this.fiveLaneDrums = new InstrumentTrack(Instrument.FiveLaneDrums);

        this.lyrics = new LyricsTrack();

        if (typeof loader === "number") {
            this.syncTrack = new SyncTrack(loader);
            return;
        }

        this.globalEvents = loader.loadGlobalEvents();
        this.syncTrack = loader.loadSyncTrack();
        this.sections = loader.loadSections();
        this.lyrics = loader.loadLyrics();

        this.fiveFretGuitar = loader.loadGuitarTrack(Instrument.FiveFretGuitar);
        this.fiveFretCoop = loader.loadGuitarTrack(Instrument.FiveFretCoopGuitar);
        this.fiveFretRhythm = loader.loadGuitarTrack(Instrument.FiveFretRhythm);
        this.fiveFretBass = loader.loadGuitarTrack(Instrument.FiveFretBass);
        this.keys = loader.loadGuitarTrack(Instrument.Keys);

        this.sixFretGuitar = loader.loadGuitarTrack(Instrument.SixFretGuitar);
        this.sixFretCoop = loader.loadGuitarTrack(Instrument.SixFretCoopGuitar);
        this.sixFretRhythm = loader.loadGuitarTrack(Instrument.SixFretRhythm);
        this.sixFretBass = loader.loadGuitarTrack(Instrument.SixFretBass);

        this.fourLaneDrums = loader.loadDrumsTrack(Instrument.FourLaneDrums, null);
        this.proDrums = loader.loadDrumsTrack(Instrument.ProDrums, null);
        this.fiveLaneDrums = loader.loadDrumsTrack(Instrument.FiveLaneDrums, null);

        this.syncTrack.finishLoading(this.getLastTick());

        this._createDrumActivationPhrases();
        this._createRangeShiftPhrases();
        this._createCrowdEvents();
        this._postProcessSections();
        this._fixDrumPhraseEnds();
    }

    static withResolution(resolution) {
        return new SongChart(resolution >>> 0);
    }

    get resolution() { return this.syncTrack.resolution; }

    get fiveFretTracks() {
        return [this.fiveFretGuitar, this.fiveFretCoop, this.fiveFretRhythm, this.fiveFretBass, this.keys];
    }

    get sixFretTracks() {
        return [this.sixFretGuitar, this.sixFretCoop, this.sixFretRhythm, this.sixFretBass];
    }

    get drumsTracks() {
        return [this.fourLaneDrums, this.proDrums, this.fiveLaneDrums];
    }

    static fromDotChart(settings, chartText) {
        const loader = MoonSongLoader.loadDotChart(settings, chartText);
        return new SongChart(loader);
    }

    getFiveFretTrack(instrument) {
        switch (instrument) {
            case Instrument.FiveFretGuitar: return this.fiveFretGuitar;
            case Instrument.FiveFretCoopGuitar: return this.fiveFretCoop;
            case Instrument.FiveFretRhythm: return this.fiveFretRhythm;
            case Instrument.FiveFretBass: return this.fiveFretBass;
            case Instrument.Keys: return this.keys;
            default: throw new Error(`Instrument ${instrument} is not a 5-fret guitar instrument!`);
        }
    }

    getSixFretTrack(instrument) {
        switch (instrument) {
            case Instrument.SixFretGuitar: return this.sixFretGuitar;
            case Instrument.SixFretCoopGuitar: return this.sixFretCoop;
            case Instrument.SixFretRhythm: return this.sixFretRhythm;
            case Instrument.SixFretBass: return this.sixFretBass;
            default: throw new Error(`Instrument ${instrument} is not a 6-fret guitar instrument!`);
        }
    }

    getDrumsTrack(instrument) {
        switch (instrument) {
            case Instrument.FourLaneDrums: return this.fourLaneDrums;
            case Instrument.ProDrums: return this.proDrums;
            case Instrument.FiveLaneDrums: return this.fiveLaneDrums;
            default: throw new Error(`Instrument ${instrument} is not a drums instrument!`);
        }
    }

    tryGetFiveFretDifficulty(instrument, difficulty) {
        return this.getFiveFretTrack(instrument).tryGetDifficulty(difficulty);
    }

    tryGetSixFretDifficulty(instrument, difficulty) {
        return this.getSixFretTrack(instrument).tryGetDifficulty(difficulty);
    }

    _allTracks() {
        return [...this.fiveFretTracks, ...this.sixFretTracks, ...this.drumsTracks];
    }

    getStartTime() {
        let t = Number.MAX_VALUE;
        for (const track of this._allTracks()) t = Math.min(track.getStartTime(), t);
        t = Math.min(this.lyrics.getStartTime(), t);
        return t;
    }

    getEndTime() {
        let t = 0;
        for (const track of this._allTracks()) t = Math.max(track.getEndTime(), t);
        t = Math.max(this.lyrics.getEndTime(), t);
        return t;
    }

    getFirstNoteStartTime() {
        let t = Number.MAX_VALUE;
        for (const track of this._allTracks()) t = Math.min(track.getFirstNoteStartTime(), t);
        return t;
    }

    getLastNoteEndTime() {
        let t = 0;
        for (const track of this._allTracks()) t = Math.max(track.getLastNoteEndTime(), t);
        return t;
    }

    getFirstTick() {
        let t = 0;
        for (const track of this._allTracks()) t = Math.min(track.getFirstTick(), t);
        t = Math.min(this.lyrics.getFirstTick(), t);
        return t;
    }

    getLastTick() {
        let t = 0;
        for (const track of this._allTracks()) t = Math.max(track.getLastTick(), t);
        t = Math.max(this.lyrics.getLastTick(), t);
        return t;
    }

    getEndEvent() {
        for (let i = 1; i <= 10; i++) {
            const index = this.globalEvents.length - i;
            if (index < 0) break;
            const text = this.globalEvents[index];
            if (text.text === TextEvents.END_MARKER) return text;
        }
        return null;
    }

    // Returns { musicStart, musicEnd } (both null when either is missing)
    getMusicEvents() {
        let musicStart = null;
        let musicEnd = null;
        for (let i = 0; i < 20; i++) {
            if (this.globalEvents.length <= i) break;
            const text = this.globalEvents[i];
            if (text.text === TextEvents.MUSIC_START) {
                musicStart = text;
                break;
            }
        }
        if (musicStart === null) return { musicStart: null, musicEnd: null };

        for (let i = 1; i <= 20; i++) {
            const index = this.globalEvents.length - i;
            if (index < 0) break;
            const text = this.globalEvents[index];
            if (text.text === TextEvents.MUSIC_END) {
                musicEnd = text;
                break;
            }
        }
        if (musicEnd === null) return { musicStart: null, musicEnd: null };
        return { musicStart, musicEnd };
    }

    getCodaEvent() {
        for (let i = this.globalEvents.length - 1; i >= 0; i--) {
            const text = this.globalEvents[i];
            if (text.text === TextEvents.BIG_ROCK_ENDING_START) return text;
        }
        return null;
    }

    // ---- SongChart.AutoGeneration.cs ----

    _postProcessSections() {
        const lastTick = this.getLastTick();
        if (this.sections.length === 0) {
            const AUTO_GEN_SECTION_COUNT = 10;
            const factors = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0];
            let startTick = 0;
            let startTime = this.syncTrack.tickToTime(0);
            for (let i = 0; i < AUTO_GEN_SECTION_COUNT; i++) {
                const endTick = doubleToUInt(lastTick * factors[i]);
                const endTime = this.syncTrack.tickToTime(endTick);
                const sectionName = `${i * 10}% - ${i + 1}0%`;
                const section = new Section(sectionName, startTime, startTick);
                section.tickLength = (endTick - startTick) >>> 0;
                section.timeLength = endTime - startTime;
                this.sections.push(section);
                startTick = endTick;
                startTime = endTime;
            }
        } else {
            const lastSection = this.sections[this.sections.length - 1];
            lastSection.tickLength = (lastTick - lastSection.tick) >>> 0;
            lastSection.timeLength = this.syncTrack.tickToTime(lastTick) - lastSection.time;
        }
    }

    _fixDrumPhraseEnds() {
        for (const drumTrack of [this.proDrums, this.fiveLaneDrums, this.fourLaneDrums]) {
            fixDrumPhraseEnds(drumTrack, (n) => n.isSoloEnd, NoteFlags.SoloEnd);
            fixDrumPhraseEnds(drumTrack, (n) => n.isStarPowerEnd, NoteFlags.StarPowerEnd);
        }
    }

    _createDrumActivationPhrases() {
        const newActivationPhrases = [];
        let chartNeedsActivationPhrases = true;
        let chartWasParsed = false;

        for (const drumTrack of [this.proDrums, this.fiveLaneDrums, this.fourLaneDrums]) {
            // Enum.GetValues(typeof(Difficulty)), reversed until a chart has been parsed
            const allPossibleDifficulties = chartWasParsed ? ALL_DIFFICULTIES.slice() : ALL_DIFFICULTIES.slice().reverse();

            for (const difficultyType of allPossibleDifficulties) {
                const thisDifficultyTrack = drumTrack.tryGetDifficulty(difficultyType);
                if (thisDifficultyTrack === null) continue;
                if (thisDifficultyTrack.isEmpty) continue;

                if (!chartWasParsed) {
                    this._parseForActivationPhrases(thisDifficultyTrack, newActivationPhrases);
                    chartWasParsed = true;

                    if (newActivationPhrases.length === 0) {
                        chartNeedsActivationPhrases = false;
                        break;
                    }
                }

                this._applyDrumActivationPhrases(thisDifficultyTrack, newActivationPhrases);
            }

            if (!chartNeedsActivationPhrases) break;
        }
    }

    _parseForActivationPhrases(diffChart, newActivationPhrases) {
        const starPowerPhrases = [];
        const soloPhrases = [];
        for (const thisPhrase of diffChart.phrases) {
            switch (thisPhrase.type) {
                case PhraseType.DrumFill:
                    return;
                case PhraseType.StarPower:
                    starPowerPhrases.push(thisPhrase);
                    break;
                case PhraseType.Solo:
                    soloPhrases.push(thisPhrase);
                    break;
                default: break;
            }
        }

        if (starPowerPhrases.length === 0) return;

        const MIN_SPACING_TIME = 2;
        const MAX_SPACING_TIME = 10;

        let spacingRefTime = starPowerPhrases[0].timeEnd;
        let currentSPPhraseIndex = 0;

        const measureBeatLines = this.syncTrack.beatlines.filter((x) => x.type === BeatlineType.Measure);
        let currentMeasureIndex = CE.lowerBoundFromTime(measureBeatLines, spacingRefTime);
        const totalMeasures = measureBeatLines.length;

        let currentSectionIndex = CE.lowerBoundFromTime(this.sections, spacingRefTime);

        const timeSigChanges = this.syncTrack.timeSignatures;
        let currentTimeSigIndex = CE.lowerBoundFromTime(timeSigChanges, spacingRefTime);

        let currentSoloIndex = CE.lowerBoundFromTime(soloPhrases, spacingRefTime);
        const lastSoloTick = CE.getLastTick(soloPhrases);

        while (currentMeasureIndex < totalMeasures - 4) {
            let measuresPerActivator = 4;
            if (measureBeatLines[currentMeasureIndex + measuresPerActivator].time - spacingRefTime > MAX_SPACING_TIME) {
                measuresPerActivator = 2;
            }

            currentMeasureIndex += measuresPerActivator;
            let currentMeasureLine = measureBeatLines[currentMeasureIndex];

            const newSectionIndex = CE.lowerBound(this.sections, currentMeasureLine.tick);
            if (newSectionIndex > currentSectionIndex) {
                currentSectionIndex = newSectionIndex;
                const currentSection = this.sections[currentSectionIndex];
                currentMeasureIndex = CE.lowerBound(measureBeatLines, currentSection.tick);
                currentMeasureLine = measureBeatLines[currentMeasureIndex];
            } else {
                const newTimeSigIndex = CE.lowerBound(timeSigChanges, currentMeasureLine.tick);
                if (newTimeSigIndex > currentTimeSigIndex) {
                    currentTimeSigIndex = newTimeSigIndex;
                    const currentTimeSig = timeSigChanges[currentTimeSigIndex];
                    currentMeasureIndex = CE.lowerBound(measureBeatLines, currentTimeSig.tick);
                    currentMeasureLine = measureBeatLines[currentMeasureIndex];
                }
            }

            const currentMeasureTick = currentMeasureLine.tick;

            const newSPPhraseIndex = CE.lowerBound(starPowerPhrases, currentMeasureTick);
            if (newSPPhraseIndex > currentSPPhraseIndex) {
                currentSPPhraseIndex = newSPPhraseIndex;
                spacingRefTime = Math.max(starPowerPhrases[currentSPPhraseIndex].timeEnd, spacingRefTime);
            }

            if (soloPhrases.length > 0 && currentMeasureTick < lastSoloTick) {
                const newSoloIndex = CE.lowerBound(soloPhrases, currentMeasureTick);
                if (newSoloIndex > currentSoloIndex) {
                    currentSoloIndex = newSoloIndex;
                    spacingRefTime = Math.max(soloPhrases[currentSoloIndex].timeEnd, spacingRefTime);
                }
            }

            const currentMeasureTime = currentMeasureLine.time;
            if (currentMeasureTime - spacingRefTime < MIN_SPACING_TIME) continue;

            const SP_MIN_NOTES = 16;
            const starPowerEndMeasureIndex = Math.min(currentMeasureIndex + 4, totalMeasures - 1);
            const starPowerEndTick = measureBeatLines[starPowerEndMeasureIndex].tick;
            let totalNotesForStarPower = 0;
            let testNote = CE.upperBoundElement(diffChart.notes, currentMeasureTick);
            while (totalNotesForStarPower < SP_MIN_NOTES && testNote != null && testNote.tick <= starPowerEndTick) {
                totalNotesForStarPower += testNote.childNotes.length + 1;
                testNote = testNote.nextNote;
            }

            if (totalNotesForStarPower < SP_MIN_NOTES) continue;

            spacingRefTime = currentMeasureLine.time;

            const previousMeasureLine = measureBeatLines[currentMeasureIndex - 1];
            const fillPhraseStartTime = previousMeasureLine.time;
            const fillPhraseStartTick = previousMeasureLine.tick;
            const newDrumFillPhrase = new Phrase(
                PhraseType.DrumFill,
                fillPhraseStartTime,
                currentMeasureTime - fillPhraseStartTime,
                fillPhraseStartTick,
                (currentMeasureTick - fillPhraseStartTick) >>> 0,
            );
            newActivationPhrases.push(newDrumFillPhrase);
        }
    }

    _applyDrumActivationPhrases(diffChart, newActivationPhrases) {
        const allNotes = diffChart.notes;
        const lastNoteTick = CE.getLastTick(allNotes);

        for (const newPhrase of newActivationPhrases) {
            const barLineTick = newPhrase.tickEnd;
            if (barLineTick > lastNoteTick) return;

            let activationNote = CE.upperBoundElement(allNotes, (barLineTick - 1) >>> 0);
            let searchForAltNote = false;

            if (activationNote != null && activationNote.tick === barLineTick) {
                if (!isIdealDrumActivationNote(activationNote, diffChart.instrument, diffChart.difficulty)) {
                    searchForAltNote = true;
                }
            } else {
                searchForAltNote = true;
                activationNote = null;
            }

            if (searchForAltNote) {
                const eighthNoteTickLength = Math.trunc(newPhrase.tickLength / 8);
                let testNote = CE.upperBoundElement(allNotes, (barLineTick - eighthNoteTickLength - 1) >>> 0);
                while (testNote != null && testNote.tick <= barLineTick + eighthNoteTickLength) {
                    if (activationNote == null) activationNote = testNote;
                    if (isIdealDrumActivationNote(testNote, diffChart.instrument, diffChart.difficulty)) {
                        activationNote = testNote;
                        break;
                    }
                    testNote = testNote.nextNote;
                }
            }

            if (activationNote == null) continue;

            for (const note of activationNote.allNotes) note.activateDrumFlag(DrumNoteFlags.StarPowerActivator);

            const activationTick = activationNote.tick;
            const phraseToApply = newPhrase.clone();
            if (activationTick !== barLineTick) {
                phraseToApply.tickLength = (activationTick - phraseToApply.tick) >>> 0;
                phraseToApply.timeLength = activationNote.time - phraseToApply.time;
            }

            const newPhraseIndex = CE.upperBound(diffChart.phrases, phraseToApply.tick);
            if (newPhraseIndex !== -1) diffChart.phrases.splice(newPhraseIndex, 0, phraseToApply);
            else diffChart.phrases.push(phraseToApply);
        }
    }

    _createCrowdEvents() {
        for (let i = this.globalEvents.length - 1; i >= 0; i--) {
            const textEvent = this.globalEvents[i];

            const crowdState = tryParseCrowdEvent(textEvent.text);
            if (crowdState !== null) {
                this.crowdEvents.unshift(new CrowdEvent(CrowdEventType.State, crowdState, ClapState.None,
                    textEvent.time, textEvent.timeLength, textEvent.tick, textEvent.tickLength));
                this.globalEvents.splice(i, 1);
                continue;
            }

            const clapState = tryParseClapEvent(textEvent.text);
            if (clapState !== null) {
                this.crowdEvents.unshift(new CrowdEvent(CrowdEventType.Clap, CrowdState.None, clapState,
                    textEvent.time, textEvent.timeLength, textEvent.tick, textEvent.tickLength));
                this.globalEvents.splice(i, 1);
            }
        }

        if (this.crowdEvents.length === 0) {
            const firstNoteTime = this.getFirstNoteStartTime();
            const lastNoteTime = this.getLastNoteEndTime();
            const firstNoteTick = this.syncTrack.timeToTick(firstNoteTime);
            const lastNoteTick = this.syncTrack.timeToTick(lastNoteTime);
            this.crowdEvents.push(new CrowdEvent(CrowdEventType.State, CrowdState.Normal, ClapState.None,
                firstNoteTime, 0, firstNoteTick, 0));
            this.crowdEvents.push(new CrowdEvent(CrowdEventType.State, CrowdState.Realtime, ClapState.None,
                lastNoteTime, 0, lastNoteTick, 0));
        }
    }

    _createRangeShiftPhrases() {
        for (const track of this.fiveFretTracks) {
            for (const difficulty of ALL_DIFFICULTIES) {
                const instrumentDifficulty = track.tryGetDifficulty(difficulty);
                if (instrumentDifficulty === null) continue;
                if (instrumentDifficulty.notes.length === 0) continue;

                const rangeShiftEvents = parseRangeShifts(instrumentDifficulty);
                for (let i = 0; i < rangeShiftEvents.length; i++) {
                    const time = rangeShiftEvents[i].time;
                    const tick = rangeShiftEvents[i].tick;

                    let timeEnd;
                    let tickEnd;
                    if (i + 1 < rangeShiftEvents.length) {
                        tickEnd = (rangeShiftEvents[i + 1].tick - 1) >>> 0;
                        timeEnd = this.syncTrack.tickToTime(tickEnd);
                    } else {
                        const lastNote = instrumentDifficulty.notes[instrumentDifficulty.notes.length - 1];
                        tickEnd = lastNote.tickEnd;
                        timeEnd = lastNote.timeEnd;
                    }

                    const range = rangeShiftEvents[i].range;
                    const size = rangeShiftEvents[i].size;
                    const newPhrase = new RangeShift(time, timeEnd - time, tick, (tickEnd - tick) >>> 0, range, size);

                    const newPhraseIndex = CE.upperBound(instrumentDifficulty.rangeShiftEvents, newPhrase.tick);
                    if (newPhraseIndex === -1) instrumentDifficulty.rangeShiftEvents.push(newPhrase);
                    else instrumentDifficulty.rangeShiftEvents.splice(newPhraseIndex, 0, newPhrase);
                }
            }
        }
    }
}

function fixDrumPhraseEnds(drumTrack, isPhraseEnd, phraseEndFlag) {
    const trackExpertPlus = drumTrack.tryGetDifficulty(Difficulty.ExpertPlus);
    if (trackExpertPlus === null) return;
    const trackExpert = drumTrack.tryGetDifficulty(Difficulty.Expert);
    if (trackExpert === null) return;

    const notesExpertPlus = trackExpertPlus.notes;
    const notesExpert = trackExpert.notes;

    const phraseEndsExpertPlus = notesExpertPlus.filter((n) => isPhraseEnd(n));
    const phraseEndsExpert = notesExpert.filter((n) => isPhraseEnd(n));

    if (phraseEndsExpertPlus.length <= phraseEndsExpert.length) return;

    let i = 1;
    for (const phraseEndExpertPlus of phraseEndsExpertPlus) {
        while (i < notesExpert.length && notesExpert[i].tick <= phraseEndExpertPlus.tick) i++;

        const phraseEndExpert = notesExpert[i - 1];
        if (!isPhraseEnd(phraseEndExpert)) {
            phraseEndExpert.activateFlag(phraseEndFlag);
            for (const child of phraseEndExpert.childNotes) child.activateFlag(phraseEndFlag);
        }
    }
}

function isIdealDrumActivationNote(note, instrument, difficulty) {
    if (difficulty < Difficulty.Medium) return true;

    let containsCrash = false;
    let containsKick = false;
    let containsSnare = false;
    for (const childNote of note.allNotes) {
        const thisPad = childNote.pad;
        if (instrument === Instrument.FiveLaneDrums) {
            containsCrash = containsCrash || thisPad === FiveLaneDrumPad.Orange;
            containsKick = containsKick || thisPad === FiveLaneDrumPad.Kick;
            containsSnare = containsSnare || thisPad === FiveLaneDrumPad.Red;
        } else {
            if (instrument === Instrument.FourLaneDrums) {
                containsCrash = containsCrash || thisPad === FourLaneDrumPad.GreenDrum;
            } else {
                containsCrash = containsCrash || thisPad === FourLaneDrumPad.GreenCymbal;
            }
            containsSnare = containsSnare || thisPad === FourLaneDrumPad.RedDrum;
            containsKick = containsKick || thisPad === FourLaneDrumPad.Kick;
        }
    }
    return containsCrash && (containsKick || containsSnare);
}

function parseRangeShifts(instrumentDifficulty) {
    const rangeShiftEvents = [];
    for (const textEvent of instrumentDifficulty.textEvents) {
        let size = -1;
        if (!textEvent.text.startsWith("ld_range_shift")) continue;

        const splitEvent = textEvent.text.split(" ");
        if (splitEvent.length !== 3 && splitEvent.length !== 4) continue;

        let eventDifficulty = tryParseInt32(splitEvent[1]);
        const range = tryParseInt32(splitEvent[2]);
        if (eventDifficulty === null || range === null) continue;
        eventDifficulty++;

        if (splitEvent.length === 4) {
            const parsed = tryParseInt32(splitEvent[3]);
            if (parsed === null) continue;
            size = parsed;
        }

        if (size < 0 || size > 5) {
            switch (eventDifficulty) {
                case Difficulty.Easy: size = 3; break;
                case Difficulty.Medium: size = 4; break;
                default: size = 5; break;
            }
        }

        if (range < 1 || range > 5) continue;
        if (range + size > 6) continue;
        if (instrumentDifficulty.difficulty !== eventDifficulty) continue;

        rangeShiftEvents.push({ time: textEvent.time, tick: textEvent.tick, range, size });
    }
    return rangeShiftEvents;
}
