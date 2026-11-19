// Ported from YARG.Core Chart/Loaders/MoonSong/MoonSongLoader.cs, MoonSongLoader.Guitar.cs and
// MoonSongLoader.Drums.cs (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).
//
// Partial class merged into one. Not ported: MIDI entry points (LoadSong/LoadMidi), venue, animation,
// vocals/lyrics, elite drums (and the elite downchart fallback, which is inert for .chart), pro guitar,
// pro keys, UltraStar, ValidateDrumsPhrase (never wired into LoadDrumsTrack) and the Moon-mode fields
// that are only written.
// Overloads: GetStem(FourLaneDrumPad/FiveLaneDrumPad) -> getStemFourLane/getStemFiveLane;
// GetGeneralFlags(2 args / 3 args) -> getGeneralFlags(moonNote, phrases, isEligibleForTrill = null)
// (the third argument is unused by C# as well); GetLengthInTime(start, tick, len) -> getLengthInTimeRaw,
// GetLengthInTime(MoonNote/MoonPhrase) -> getLengthInTime (both have .tick and .length).
// CurrentPhrases is a Map<MoonPhrase.Type, MoonPhrase>.

import { MoonNote } from "../../../moonscraperChartParser/events/moonNote.js";
import { MoonPhrase } from "../../../moonscraperChartParser/events/moonPhrase.js";
import { MoonSong } from "../../../moonscraperChartParser/moonSong.js";
import { readFromText } from "../../../moonscraperChartParser/io/chart/chartReader.js";
import { cloneParseSettings, DrumsType } from "../../parsingProperties.js";
import { Instrument, Difficulty, GameMode, toNativeGameMode } from "../../../instrumentEnums.js";
import { DrumsMixSetting, TextEvents, convertToPhrases, tryParseDrumsMixEvent } from "../../../parsing/textEvents.js";
import { LyricEvent } from "../../tracks/lyrics/lyricEvent.js";
import { LyricsPhrase } from "../../tracks/lyrics/lyricsPhrase.js";
import { LyricsTrack } from "../../tracks/lyrics/lyricsTrack.js";
import { deferredLyricJoinWorkaround, getLyricFlags, LyricSymbolFlags, stripForLyrics } from "../../tracks/lyrics/lyricSymbols.js";
import { NoteFlags } from "../../notes/note.js";
import {
    GuitarNote, GuitarNoteType, GuitarNoteFlags, FiveFretGuitarFret, SixFretGuitarFret,
} from "../../notes/guitarNote.js";
import {
    DrumNote, DrumNoteType, DrumNoteFlags, DrumStem, FourLaneDrumPad, FiveLaneDrumPad,
} from "../../notes/drumNote.js";
import { Phrase, PhraseType } from "../../events/phrase.js";
import { TextEvent } from "../../events/textEvent.js";
import { Section } from "../../events/section.js";
import { InstrumentDifficulty } from "../../tracks/instrumentDifficulty.js";
import { InstrumentTrack } from "../../tracks/instrumentTrack.js";
import { otherPadOfSameColor } from "../../../extensions/noteExtensions.js";

const UINT_MAX = 0xFFFFFFFF;
const CODA_START = "coda";
const MIDCODA_START = "midcoda";
const MIDCODA_END = "midcoda_end";

// MidReader.GetCodaRanges. A midcoda_end with no open range indexes codaRanges[^1] on an empty list
// in C# and throws; this port throws too.
function getCodaRanges(song) {
    let codaCount = 0;
    const codaRanges = [];
    for (const ev of song.events) {
        if (ev.text === MIDCODA_START) {
            if (codaRanges.length > 0 && codaRanges[codaRanges.length - 1][1] === UINT_MAX) {
                codaRanges.length = 0;
                return codaRanges;
            }
            codaCount++;
            codaRanges.push([ev.tick, UINT_MAX]);
        } else if (ev.text === MIDCODA_END) {
            if (codaCount !== codaRanges.length) {
                codaRanges.length = 0;
                return codaRanges;
            }
            if (codaRanges.length === 0) throw new Error("ArgumentOutOfRangeException: codaRanges[^1] on an empty list");
            codaRanges[codaRanges.length - 1][1] = ev.tick;
        } else if (ev.text === CODA_START) {
            if (codaRanges.length > 0 && codaRanges[codaRanges.length - 1][1] === UINT_MAX) {
                codaRanges.length = 0;
            }
            codaRanges.push([ev.tick, UINT_MAX]);
            break;
        }
    }
    return codaRanges;
}

function yargInstrumentToMoonInstrument(instrument) {
    const M = MoonSong.MoonInstrument;
    switch (instrument) {
        case Instrument.FiveFretGuitar: return M.Guitar;
        case Instrument.FiveFretCoopGuitar: return M.GuitarCoop;
        case Instrument.FiveFretBass: return M.Bass;
        case Instrument.FiveFretRhythm: return M.Rhythm;
        case Instrument.Keys: return M.Keys;
        case Instrument.SixFretGuitar: return M.GHLiveGuitar;
        case Instrument.SixFretCoopGuitar: return M.GHLiveCoop;
        case Instrument.SixFretBass: return M.GHLiveBass;
        case Instrument.SixFretRhythm: return M.GHLiveRhythm;
        case Instrument.FourLaneDrums:
        case Instrument.FiveLaneDrums:
        case Instrument.ProDrums: return M.Drums;
        default: throw new Error(`Unhandled instrument ${instrument}!`);
    }
}

function yargDifficultyToMoonDifficulty(difficulty) {
    const D = MoonSong.Difficulty;
    switch (difficulty) {
        case Difficulty.Beginner:
        case Difficulty.Easy: return D.Easy;
        case Difficulty.Medium: return D.Medium;
        case Difficulty.Hard: return D.Hard;
        case Difficulty.Expert:
        case Difficulty.ExpertPlus: return D.Expert;
        default: throw new Error(`Invalid difficulty ${difficulty}!`);
    }
}

function moonPhraseToPhraseType(type) {
    const T = MoonPhrase.Type;
    switch (type) {
        case T.Starpower: return PhraseType.StarPower;
        case T.Solo: return PhraseType.Solo;
        case T.Versus_Player1: return PhraseType.VersusPlayer1;
        case T.Versus_Player2: return PhraseType.VersusPlayer2;
        case T.TremoloLane: return PhraseType.TremoloLane;
        case T.TrillLane: return PhraseType.TrillLane;
        case T.BigRockEnding: return PhraseType.BigRockEnding;
        case T.Coda: return PhraseType.Coda;
        case T.ProDrums_Activation: return PhraseType.DrumFill;
        case T.ProDrums_KickLane: return PhraseType.KickLane;
        case T.ProKeys_RangeShift0: return PhraseType.ProKeys_RangeShift0;
        case T.ProKeys_RangeShift1: return PhraseType.ProKeys_RangeShift1;
        case T.ProKeys_RangeShift2: return PhraseType.ProKeys_RangeShift2;
        case T.ProKeys_RangeShift3: return PhraseType.ProKeys_RangeShift3;
        case T.ProKeys_RangeShift4: return PhraseType.ProKeys_RangeShift4;
        case T.ProKeys_RangeShift5: return PhraseType.ProKeys_RangeShift5;
        case T.EliteDrums_DiscoFlip: return PhraseType.EliteDrums_DiscoFlip;
        default: return null;
    }
}

// MoonSongLoader.IsEventInPhrase
function isEventInPhrase(songObj, phrase, inclusiveEnd = false) {
    if (songObj == null || phrase == null) return false;
    if (phrase.length === 0) return songObj.tick === phrase.tick;
    return inclusiveEnd
        ? phrase.tick <= songObj.tick && songObj.tick <= phrase.tick + phrase.length
        : phrase.tick <= songObj.tick && songObj.tick < phrase.tick + phrase.length;
}

// MoonSongLoader.GetNotesInLanePhrase; returns { notes, nextIndex }
function getNotesInLanePhrase(phrases, phraseIndex, allNotes, startingIndex, lanesCanOverlap) {
    const phrase = phrases[phraseIndex];
    let conterminousNextLaneExists = false;
    for (let i = phraseIndex; i < phrases.length; i++) {
        const laterPhrase = phrases[i];
        if (laterPhrase.tick > phrase.tickEnd) break;
        if (laterPhrase.tick === phrase.tickEnd &&
            (laterPhrase.type === PhraseType.TremoloLane || laterPhrase.type === PhraseType.TrillLane)) {
            conterminousNextLaneExists = true;
            break;
        }
    }

    const notesInPhrase = [];
    let nextIndex = startingIndex;
    for (let i = startingIndex; i < allNotes.length; i++) {
        const note = allNotes[i];
        if (note.tick < phrase.tick) continue;
        if (conterminousNextLaneExists && note.tick === phrase.tickEnd) break;
        if (note.tick > phrase.tickEnd) break;
        if (!lanesCanOverlap) nextIndex = i + 1;
        notesInPhrase.push(note);
    }
    return { notes: notesInPhrase, nextIndex };
}

// MoonSongLoader.Lyrics.cs: LyricConverter (ITextPhraseConverter)
class LyricConverter {
    constructor(song) {
        this._moonSong = song;
        this.phrases = [];
        this._currentLyrics = [];
        // Vocals_Censorship notes of the Vocals chart; a .chart never fills that chart
        this._censoredNotes = song.getChart(MoonSong.MoonInstrument.Vocals, MoonSong.Difficulty.Expert).notes
            .filter((n) => (n.flags & MoonNote.Flags.Vocals_Censorship) !== 0);
        this._censorNoteIndex = 0;
        this.startEvent = TextEvents.LYRIC_PHRASE_START;
        this.endEvent = TextEvents.LYRIC_PHRASE_END;
    }

    _isCensorableAtTick(tick) {
        // Check if the current censor note is before the tick
        while (this._censorNoteIndex < this._censoredNotes.length &&
            (this._censoredNotes[this._censorNoteIndex].tick + this._censoredNotes[this._censorNoteIndex].length) >>> 0 <= tick) {
            this._censorNoteIndex++;
        }
        // Check if the current censor note is at the tick
        if (this._censorNoteIndex < this._censoredNotes.length) {
            const censorNote = this._censoredNotes[this._censorNoteIndex];
            if (censorNote.tick === tick) return true;
        }
        return false;
    }

    addPhrase(startTick, endTick) {
        if (this._currentLyrics.length < 1) return;
        const startTime = this._moonSong.tickToTime(startTick);
        const endTime = this._moonSong.tickToTime(endTick);
        this.phrases.push(new LyricsPhrase(startTime, endTime - startTime, startTick, (endTick - startTick) >>> 0, this._currentLyrics));
        this._currentLyrics = [];
    }

    addPhraseEvent(text, tick) {
        // Ignore non-lyric events
        if (!text.startsWith(TextEvents.LYRIC_PREFIX_WITH_SPACE)) return;

        let lyric = text.substring(TextEvents.LYRIC_PREFIX_WITH_SPACE.length);
        lyric = deferredLyricJoinWorkaround(this._currentLyrics, lyric, false, LyricEvent);

        // Handle lyric modifiers
        let flags = getLyricFlags(lyric);

        // Strip special symbols from lyrics
        let strippedLyric = lyric.length !== 0 ? stripForLyrics(lyric) : "";

        if (strippedLyric.trim() === "") {
            // Allow empty lyrics for lyric gimmick purposes
            flags |= LyricSymbolFlags.JoinWithNext;
            strippedLyric = "";
        }

        const time = this._moonSong.tickToTime(tick);
        this._currentLyrics.push(new LyricEvent(flags, strippedLyric, time, tick, this._isCensorableAtTick(tick)));
    }
}

export class MoonSongLoader {
    constructor(song, settings) {
        this._moonSong = song;
        this._settings = settings;
        this._inclusiveSoloBoundary = false;
        this._currentMode = 0;
        this._currentInstrument = 0;
        this._currentDifficulty = 0;
        this._mixSetting = DrumsMixSetting.None;
        this._codaTime = this._findCodaTime();
        this._codaTicks = getCodaRanges(song);
    }

    // LoadDotChart(ParseSettings settings, ReadOnlySpan<char> chartText). C# takes settings by value and
    // ChartReader.ReadFromText mutates that copy (ref), so the copy is made here.
    static loadDotChart(settings, chartText) {
        const copy = cloneParseSettings(settings);
        const song = readFromText(copy, chartText);
        const loader = new MoonSongLoader(song, cloneParseSettings(copy));
        loader._inclusiveSoloBoundary = true;
        return loader;
    }

    // The settings after parsing (DrumsType is resolved by the reader); not in C#
    get settings() { return this._settings; }

    // ---- Shared parts (MoonSongLoader.cs) ----

    loadGlobalEvents() {
        const textEvents = [];
        for (const moonText of this._moonSong.events) {
            const time = this._moonSong.tickToTime(moonText.tick);
            textEvents.push(new TextEvent(moonText.text, time, moonText.tick));
        }
        return textEvents;
    }

    loadLyrics() {
        const converter = new LyricConverter(this._moonSong);
        let maxTick = 0;
        for (const chart of this._moonSong.charts) {
            const last = chart.events.length > 0 ? chart.events[chart.events.length - 1] : null;
            const v = last !== null ? (last.tick + this._moonSong.resolution) >>> 0 : 0;
            if (v > maxTick) maxTick = v;
        }
        convertToPhrases(this._moonSong.events, converter, maxTick);
        return new LyricsTrack(converter.phrases);
    }

    loadSections() {
        const sections = [];
        const moonSections = this._moonSong.sections;
        for (let i = 0; i < moonSections.length;) {
            const moonSection = moonSections[i];
            const time = this._moonSong.tickToTime(moonSection.tick);
            sections.push(new Section(moonSection.text, time, moonSection.tick));
            if (++i < moonSections.length) {
                const next = this._moonSong.tickToTime(moonSections[i].tick);
                const last = sections[sections.length - 1];
                last.timeLength = next - time;
                last.tickLength = (moonSections[i].tick - moonSection.tick) >>> 0;
            }
        }
        return sections;
    }

    loadSyncTrack() {
        return this._moonSong.syncTrack;
    }

    _loadDifficulty(instrument, difficulty, createNote, processText = null, validatePhrase = null,
        finalPassDelegate = null) {
        this._currentMode = toNativeGameMode(instrument);
        this._currentInstrument = instrument;
        this._currentDifficulty = difficulty;

        const moonChart = this._moonSong.getChart(
            yargInstrumentToMoonInstrument(instrument), yargDifficultyToMoonDifficulty(difficulty));
        const notes = this._getNotes(moonChart, difficulty, createNote, processText);
        const phrases = this._getPhrases(moonChart, validatePhrase);
        const textEvents = this._getTextEvents(moonChart);

        const chart = new InstrumentDifficulty(instrument, difficulty, notes, phrases, textEvents);
        if (finalPassDelegate !== null) finalPassDelegate(chart);
        return chart;
    }

    _getNotes(moonChart, difficulty, createNote, processText = null) {
        const notes = [];
        let moonPhraseIndex = 0;
        let moonTextIndex = 0;
        const currentPhrases = new Map();

        for (const moonNote of moonChart.notes) {
            while (moonPhraseIndex < moonChart.specialPhrases.length) {
                const moonPhrase = moonChart.specialPhrases[moonPhraseIndex];
                if (moonPhrase.tick > moonNote.tick) break;
                currentPhrases.set(moonPhrase.type, moonPhrase);
                moonPhraseIndex++;
            }

            if (processText !== null) {
                while (moonTextIndex < moonChart.events.length) {
                    const moonText = moonChart.events[moonTextIndex];
                    if (moonText.tick > moonNote.tick) break;
                    processText(moonText);
                    moonTextIndex++;
                }
            }

            if (difficulty !== Difficulty.ExpertPlus && (moonNote.flags & MoonNote.Flags.InstrumentPlus) !== 0) {
                continue;
            }

            const newNote = createNote(moonNote, currentPhrases, notes);
            this._addNoteToList(notes, newNote);
        }
        return notes;
    }

    _getPhrases(moonChart, validatePhrase = null) {
        const phrases = [];
        for (const moonPhrase of moonChart.specialPhrases) {
            const phraseType = moonPhraseToPhraseType(moonPhrase.type);
            if (phraseType === null) continue;

            const time = this._moonSong.tickToTime(moonPhrase.tick);
            const newPhrase = new Phrase(phraseType, time, this.getLengthInTime(moonPhrase), moonPhrase.tick,
                moonPhrase.length);
            if (validatePhrase === null) {
                phrases.push(newPhrase);
                continue;
            }
            const validated = validatePhrase(newPhrase, phrases);
            if (validated !== null) phrases.push(validated);
        }
        return phrases;
    }

    _getTextEvents(moonChart) {
        const textEvents = [];
        for (const moonText of moonChart.events) {
            const time = this._moonSong.tickToTime(moonText.tick);
            textEvents.push(new TextEvent(moonText.text, time, moonText.tick));
        }
        return textEvents;
    }

    _getGeneralFlags(moonNote, currentPhrases, _isEligibleForTrill = null) {
        let flags = NoteFlags.None;
        const previous = moonNote.previousSeperateMoonNote;
        const next = moonNote.nextSeperateMoonNote;

        const starPower = currentPhrases.get(MoonPhrase.Type.Starpower);
        if (starPower !== undefined && isEventInPhrase(moonNote, starPower, false)) {
            flags |= NoteFlags.StarPower;
            if (previous == null || !isEventInPhrase(previous, starPower, false)) flags |= NoteFlags.StarPowerStart;
            if (next == null || !isEventInPhrase(next, starPower, false)) flags |= NoteFlags.StarPowerEnd;
        }

        const solo = currentPhrases.get(MoonPhrase.Type.Solo);
        if (solo !== undefined && isEventInPhrase(moonNote, solo, this._inclusiveSoloBoundary)) {
            flags |= NoteFlags.Solo;
            if (previous == null || !isEventInPhrase(previous, solo, this._inclusiveSoloBoundary)) {
                flags |= NoteFlags.SoloStart;
            }
            if (next == null || !isEventInPhrase(next, solo, this._inclusiveSoloBoundary)) {
                flags |= NoteFlags.SoloEnd;
            }
        }

        const bre = currentPhrases.get(MoonPhrase.Type.BigRockEnding);
        if (bre !== undefined && isEventInPhrase(moonNote, bre, true)) flags |= NoteFlags.BigRockEnding;

        if ((moonNote.flags & MoonNote.Flags.CodaEnd) !== 0) flags |= NoteFlags.CodaEnd;

        return flags;
    }

    _addNoteToList(notes, note) {
        let currentParent = notes.length > 0 ? notes[notes.length - 1] : null;
        let previousParent = notes.length > 1 ? notes[notes.length - 2] : null;

        if (currentParent != null) {
            if (note.tick === currentParent.tick) {
                note.previousNote = previousParent;
                currentParent.addChildNote(note);
                return;
            } else if (((note.tick - currentParent.tick) >>> 0) <= this._settings.noteSnapThreshold) {
                note.copyValuesFrom(currentParent);
                note.previousNote = previousParent;
                currentParent.addChildNote(note);
                return;
            }
        }

        previousParent = currentParent;
        currentParent = note;

        if (previousParent != null) {
            previousParent.nextNote = currentParent;
            for (const child of previousParent.childNotes) child.nextNote = currentParent;
            currentParent.previousNote = previousParent;
        }
        notes.push(note);
    }

    getLengthInTimeRaw(startTime, tick, tickLength) {
        return this._moonSong.tickToTime((tick + tickLength) >>> 0) - startTime;
    }

    // GetLengthInTime(MoonNote) / (MoonPhrase): same shape
    getLengthInTime(obj) {
        const time = this._moonSong.tickToTime(obj.tick);
        return this.getLengthInTimeRaw(time, obj.tick, obj.length);
    }

    _findCodaTime() {
        const events = this._moonSong.events;
        for (let i = events.length - 1; i >= 0; i--) {
            if (events[i].text !== CODA_START) continue;
            return this._moonSong.tickToTime(events[i].tick);
        }
        return Number.MAX_VALUE;
    }

    // ---- Guitar (MoonSongLoader.Guitar.cs) ----

    loadGuitarTrack(instrument) {
        switch (toNativeGameMode(instrument)) {
            case GameMode.FiveFretGuitar:
                return this._loadGuitarTrack(instrument, (m, p, n) => this._createFiveFretGuitarNote(m, p, n));
            case GameMode.SixFretGuitar:
                return this._loadGuitarTrack(instrument, (m, p, n) => this._createSixFretGuitarNote(m, p, n));
            default:
                throw new Error(`Instrument ${instrument} is not a guitar instrument!`);
        }
    }

    _loadGuitarTrack(instrument, createNote) {
        const validate = (phrase, phrases) => this._validateGuitarPhrase(phrase, phrases);
        const beginner = (m, p, n) => this._createFiveFretBeginnerNote(m, p, n);
        const difficulties = new Map();
        difficulties.set(Difficulty.Beginner,
            this._loadDifficulty(instrument, Difficulty.Beginner, beginner, null, validate, guitarFinalPass));
        for (const d of [Difficulty.Easy, Difficulty.Medium, Difficulty.Hard, Difficulty.Expert]) {
            difficulties.set(d, this._loadDifficulty(instrument, d, createNote, null, validate, guitarFinalPass));
        }
        return new InstrumentTrack(instrument, difficulties);
    }

    _createFiveFretGuitarNote(moonNote, currentPhrases, _notes) {
        const fret = getFiveFretGuitarFret(moonNote);
        const noteType = this._getGuitarNoteType(moonNote);
        const generalFlags = this._getGeneralFlags(moonNote, currentPhrases);
        const guitarFlags = this._getGuitarNoteFlags(moonNote);
        const time = this._moonSong.tickToTime(moonNote.tick);
        return new GuitarNote(fret, noteType, guitarFlags, generalFlags, time, this.getLengthInTime(moonNote),
            moonNote.tick, moonNote.length);
    }

    _createFiveFretBeginnerNote(moonNote, currentPhrases, _notes) {
        const fret = FiveFretGuitarFret.Wildcard;
        const noteType = GuitarNoteType.Strum;
        const generalFlags = this._getGeneralFlags(moonNote, currentPhrases);
        const guitarFlags = GuitarNoteFlags.None;
        const time = this._moonSong.tickToTime(moonNote.tick);

        let tickLength;
        const nextSep = moonNote.nextSeperateMoonNote;
        if (nextSep != null && nextSep.tick < moonNote.tick + moonNote.length) {
            tickLength = (nextSep.tick - moonNote.tick) >>> 0;
        } else {
            tickLength = moonNote.length;
        }
        const timeLength = this.getLengthInTimeRaw(time, moonNote.tick, tickLength);
        return new GuitarNote(fret, noteType, guitarFlags, generalFlags, time, timeLength, moonNote.tick, tickLength);
    }

    _createSixFretGuitarNote(moonNote, currentPhrases, _notes) {
        const fret = getSixFretGuitarFret(moonNote);
        const noteType = this._getGuitarNoteType(moonNote);
        const generalFlags = this._getGeneralFlags(moonNote, currentPhrases);
        const guitarFlags = this._getGuitarNoteFlags(moonNote);
        const time = this._moonSong.tickToTime(moonNote.tick);
        return new GuitarNote(fret, noteType, guitarFlags, generalFlags, time, this.getLengthInTime(moonNote),
            moonNote.tick, moonNote.length);
    }

    _getGuitarNoteType(moonNote) {
        let type = moonNote.getGuitarNoteType(this._moonSong.hopoThreshold);
        if (this._settings.chordHopoCancellation && type === MoonNote.MoonNoteType.Hopo &&
            !moonNote.isChord && (moonNote.flags & MoonNote.Flags.Forced_Hopo) === 0) {
            const previous = moonNote.previousSeperateMoonNote;
            if (previous != null && previous.isChord) {
                for (const note of previous.chord) {
                    if (note.guitarFret === moonNote.guitarFret) {
                        type = MoonNote.MoonNoteType.Strum;
                        break;
                    }
                }
            }
        }
        switch (type) {
            case MoonNote.MoonNoteType.Strum: return GuitarNoteType.Strum;
            case MoonNote.MoonNoteType.Hopo: return GuitarNoteType.Hopo;
            case MoonNote.MoonNoteType.Tap: return GuitarNoteType.Tap;
            default: throw new Error(`Unhandled Moonscraper note type ${type}!`);
        }
    }

    _getGuitarNoteFlags(moonNote) {
        let flags = GuitarNoteFlags.None;
        const noteEndTick = moonNote.tick + moonNote.length;

        const nextNote = moonNote.nextSeperateMoonNote;
        const ticksToNextNote = nextNote != null ? (nextNote.tick - moonNote.tick) >>> 0 : 0;
        if (nextNote != null && noteEndTick > nextNote.tick && ticksToNextNote > this._settings.noteSnapThreshold) {
            flags |= GuitarNoteFlags.ExtendedSustain;
        }

        let prevNote = moonNote.previousSeperateMoonNote;
        if (prevNote != null) {
            const prevNoteTick = prevNote.tick;
            let largestLength = 0;
            while (prevNote != null && prevNote.previous?.tick === prevNote.tick) {
                largestLength = Math.max(largestLength, prevNote.length);
                prevNote = prevNote.previous;
            }
            const prevNoteEndTick = prevNoteTick + largestLength;
            const ticksToPrevNote = (moonNote.tick - prevNoteTick) >>> 0;
            if (prevNoteEndTick > moonNote.tick && moonNote.length > 0 &&
                ticksToPrevNote > this._settings.noteSnapThreshold) {
                flags |= GuitarNoteFlags.ExtendedSustain;
            }
        }

        for (const note of moonNote.chord) {
            if (note.length !== moonNote.length) {
                flags |= GuitarNoteFlags.Disjoint;
                break;
            }
        }
        return flags;
    }

    _validateGuitarPhrase(phrase, phrases) {
        if (phrase.type === PhraseType.BigRockEnding) {
            if (!this._isWithinCoda(phrase)) return null;
        }
        for (const other of phrases) {
            if (other.type === phrase.type && other.tick === phrase.tick && other.tickEnd === phrase.tickEnd) {
                return null;
            }
        }
        return phrase;
    }

    _isWithinCoda(phrase) {
        for (const [start, end] of this._codaTicks) {
            if (phrase.tick >= start && phrase.tickEnd <= end) return true;
        }
        return false;
    }

    // ---- Drums (MoonSongLoader.Drums.cs) ----

    // eliteDrumsFallback is accepted for parity but unused: no elite drums exist in .chart files, so
    // the downchart fallback never produces anything.
    loadDrumsTrack(instrument, _eliteDrumsFallback = null) {
        this._mixSetting = DrumsMixSetting.None;
        switch (toNativeGameMode(instrument)) {
            case GameMode.FourLaneDrums:
                return this._loadDrumsTrack(instrument, (m, p, n) => this._createFourLaneDrumNote(m, p, n));
            case GameMode.FiveLaneDrums:
                return this._loadDrumsTrack(instrument, (m, p, n) => this._createFiveLaneDrumNote(m, p, n));
            default:
                throw new Error(`Instrument ${instrument} is not a drums instrument!`);
        }
    }

    _loadDrumsTrack(instrument, createNote) {
        // The ProDrums instrument takes the five-lane beginner delegate in C# (only FourLaneDrums is checked).
        const beginnerNoteDelegate = instrument === Instrument.FourLaneDrums
            ? (m, p, n) => this._createFourLaneDrumBeginnerNote(m, p, n)
            : (m, p, n) => this._createFiveLaneDrumBeginnerNote(m, p, n);
        const handleText = (t) => this._handleTextEvent(t);

        const difficulties = new Map();
        difficulties.set(Difficulty.Beginner,
            this._loadDifficulty(instrument, Difficulty.Beginner, beginnerNoteDelegate, handleText, null, drumsFinalPass));
        for (const d of [Difficulty.Easy, Difficulty.Medium, Difficulty.Hard, Difficulty.Expert,
            Difficulty.ExpertPlus]) {
            difficulties.set(d, this._loadDifficulty(instrument, d, createNote, handleText, null, drumsFinalPass));
        }
        return new InstrumentTrack(instrument, difficulties);
    }

    _createFourLaneDrumNote(moonNote, currentPhrases, _notes) {
        const pad = this._getFourLaneDrumPad(moonNote);
        const noteType = getDrumNoteType(moonNote);
        const generalFlags = this._getGeneralFlags(moonNote, currentPhrases, isEligibleForDrumTrill);
        const drumFlags = DrumNoteFlags.None;
        const time = this._moonSong.tickToTime(moonNote.tick);
        const isDoubleKick = pad === FourLaneDrumPad.Kick && (moonNote.flags & MoonNote.Flags.InstrumentPlus) !== 0;
        return new DrumNote(pad, noteType, drumFlags, generalFlags, time, moonNote.tick, isDoubleKick,
            this._getStemFourLane(pad));
    }

    _createFiveLaneDrumNote(moonNote, currentPhrases, _notes) {
        const pad = this._getFiveLaneDrumPad(moonNote);
        const noteType = getDrumNoteType(moonNote);
        const generalFlags = this._getGeneralFlags(moonNote, currentPhrases, isEligibleForDrumTrill);
        const drumFlags = DrumNoteFlags.None;
        const time = this._moonSong.tickToTime(moonNote.tick);
        const isDoubleKick = pad === FiveLaneDrumPad.Kick && (moonNote.flags & MoonNote.Flags.InstrumentPlus) !== 0;
        return new DrumNote(pad, noteType, drumFlags, generalFlags, time, moonNote.tick, isDoubleKick,
            getStemFiveLane(pad));
    }

    _createFourLaneDrumBeginnerNote(moonNote, currentPhrases, _notes) {
        const pad = FourLaneDrumPad.Wildcard;
        let generalFlags = this._getGeneralFlags(moonNote, currentPhrases);
        if ((generalFlags & NoteFlags.Trill) !== 0) {
            generalFlags &= ~NoteFlags.Trill;
            generalFlags |= NoteFlags.Tremolo;
        }
        const time = this._moonSong.tickToTime(moonNote.tick);
        return new DrumNote(pad, DrumNoteType.Neutral, DrumNoteFlags.None, generalFlags, time, moonNote.tick, false,
            this._getStemFourLane(pad));
    }

    _createFiveLaneDrumBeginnerNote(moonNote, currentPhrases, _notes) {
        const pad = FiveLaneDrumPad.Wildcard;
        let generalFlags = this._getGeneralFlags(moonNote, currentPhrases);
        if ((generalFlags & NoteFlags.Trill) !== 0) {
            generalFlags &= ~NoteFlags.Trill;
            generalFlags |= NoteFlags.Tremolo;
        }
        const time = this._moonSong.tickToTime(moonNote.tick);
        return new DrumNote(pad, DrumNoteType.Neutral, DrumNoteFlags.None, generalFlags, time, moonNote.tick, false,
            getStemFiveLane(pad));
    }

    _getStemFourLane(pad) {
        const swapRedYellow = this._isDiscoStemFlipEnabled();
        switch (pad) {
            case FourLaneDrumPad.Kick: return DrumStem.Kick;
            case FourLaneDrumPad.RedDrum: return swapRedYellow ? DrumStem.Else : DrumStem.Snare;
            case FourLaneDrumPad.YellowDrum: return swapRedYellow ? DrumStem.Snare : DrumStem.Toms;
            case FourLaneDrumPad.YellowCymbal: return DrumStem.Else;
            case FourLaneDrumPad.BlueDrum: return DrumStem.Toms;
            case FourLaneDrumPad.GreenDrum: return DrumStem.Toms;
            default: return DrumStem.Else;
        }
    }

    _isDiscoStemFlipEnabled() {
        if (this._mixSetting === DrumsMixSetting.DiscoNoFlip) return true;
        return this._currentInstrument === Instrument.FourLaneDrums && this._mixSetting === DrumsMixSetting.DiscoFlip;
    }

    _handleTextEvent(text) {
        if (this._settings.drumsType !== DrumsType.FourLane && this._currentInstrument === Instrument.FourLaneDrums) {
            return;
        }
        const parsed = tryParseDrumsMixEvent(text.text);
        if (parsed === null) return;

        let currentDiff = this._currentDifficulty;
        if (currentDiff === Difficulty.ExpertPlus) currentDiff = Difficulty.Expert;
        if (parsed.difficulty !== currentDiff) return;

        this._mixSetting = parsed.setting;
    }

    _getFourLaneDrumPad(moonNote) {
        switch (this._settings.drumsType) {
            case DrumsType.FourLane: return this._moonNoteToFourLane(moonNote);
            case DrumsType.FiveLane: return this._getFourLaneFromFiveLane(moonNote);
            default: throw new Error(`Unexpected drums type ${this._settings.drumsType}! (Drums type should have been calculated by now)`);
        }
    }

    _getFourLaneFromFiveLane(moonNote) {
        const fiveLanePad = moonNoteToFiveLane(moonNote);
        let pad;
        switch (fiveLanePad) {
            case FiveLaneDrumPad.Kick: pad = FourLaneDrumPad.Kick; break;
            case FiveLaneDrumPad.Red: pad = FourLaneDrumPad.RedDrum; break;
            case FiveLaneDrumPad.Yellow: pad = FourLaneDrumPad.YellowCymbal; break;
            case FiveLaneDrumPad.Blue: pad = FourLaneDrumPad.BlueDrum; break;
            case FiveLaneDrumPad.Orange: pad = FourLaneDrumPad.GreenCymbal; break;
            case FiveLaneDrumPad.Green: pad = FourLaneDrumPad.GreenDrum; break;
            default: throw new Error(`Invalid five lane drum pad ${fiveLanePad}!`);
        }

        if (pad === FourLaneDrumPad.GreenCymbal) {
            for (const note of moonNote.chord) {
                if (note === moonNote) continue;
                const otherPad = moonNoteToFiveLane(note);
                if (pad === FourLaneDrumPad.GreenCymbal && otherPad === FiveLaneDrumPad.Green) {
                    pad = FourLaneDrumPad.BlueCymbal;
                }
            }
        }

        if (this._currentInstrument === Instrument.FourLaneDrums) {
            switch (pad) {
                case FourLaneDrumPad.YellowCymbal: pad = FourLaneDrumPad.YellowDrum; break;
                case FourLaneDrumPad.BlueCymbal: pad = FourLaneDrumPad.BlueDrum; break;
                case FourLaneDrumPad.GreenCymbal: pad = FourLaneDrumPad.GreenDrum; break;
                default: break;
            }
        }
        return pad;
    }

    _getFiveLaneDrumPad(moonNote) {
        switch (this._settings.drumsType) {
            case DrumsType.FiveLane: return moonNoteToFiveLane(moonNote);
            case DrumsType.FourLane: return this._getFiveLaneFromFourLane(moonNote);
            default: throw new Error(`Unexpected drums type ${this._settings.drumsType}! (Drums type should have been calculated by now)`);
        }
    }

    _getFiveLaneFromFourLane(moonNote) {
        const fourLanePad = this._moonNoteToFourLane(moonNote);
        let pad;
        switch (fourLanePad) {
            case FourLaneDrumPad.Kick: pad = FiveLaneDrumPad.Kick; break;
            case FourLaneDrumPad.RedDrum: pad = FiveLaneDrumPad.Red; break;
            case FourLaneDrumPad.YellowCymbal: pad = FiveLaneDrumPad.Yellow; break;
            case FourLaneDrumPad.YellowDrum: pad = FiveLaneDrumPad.Blue; break;
            case FourLaneDrumPad.BlueCymbal: pad = FiveLaneDrumPad.Orange; break;
            case FourLaneDrumPad.BlueDrum: pad = FiveLaneDrumPad.Blue; break;
            case FourLaneDrumPad.GreenCymbal: pad = FiveLaneDrumPad.Orange; break;
            case FourLaneDrumPad.GreenDrum: pad = FiveLaneDrumPad.Green; break;
            default: throw new Error(`Invalid four lane drum pad ${fourLanePad}!`);
        }

        if (pad === FiveLaneDrumPad.Blue || pad === FiveLaneDrumPad.Orange) {
            for (const note of moonNote.chord) {
                if (note === moonNote) continue;
                const otherPad = this._moonNoteToFourLane(note);
                if (pad === FiveLaneDrumPad.Blue && otherPad === FourLaneDrumPad.BlueDrum) {
                    pad = FiveLaneDrumPad.Red;
                } else if (pad === FiveLaneDrumPad.Orange && otherPad === FourLaneDrumPad.GreenCymbal) {
                    pad = FiveLaneDrumPad.Yellow;
                }
            }
        }
        return pad;
    }

    _moonNoteToFourLane(moonNote) {
        let pad;
        switch (moonNote.drumPad) {
            case MoonNote.DrumPad.Kick: pad = FourLaneDrumPad.Kick; break;
            case MoonNote.DrumPad.Red: pad = FourLaneDrumPad.RedDrum; break;
            case MoonNote.DrumPad.Yellow: pad = FourLaneDrumPad.YellowDrum; break;
            case MoonNote.DrumPad.Blue: pad = FourLaneDrumPad.BlueDrum; break;
            case MoonNote.DrumPad.Orange: pad = FourLaneDrumPad.GreenDrum; break;
            case MoonNote.DrumPad.Green: pad = FourLaneDrumPad.GreenDrum; break;
            default: throw new Error(`Invalid Moonscraper drum pad ${moonNote.drumPad}!`);
        }

        if (this._currentInstrument !== Instrument.FourLaneDrums) {
            let flags = moonNote.flags;
            if (this._mixSetting === DrumsMixSetting.DiscoFlip) {
                if (pad === FourLaneDrumPad.RedDrum) {
                    pad = FourLaneDrumPad.YellowDrum;
                    flags |= MoonNote.Flags.ProDrums_Cymbal;
                } else if (pad === FourLaneDrumPad.YellowDrum) {
                    pad = FourLaneDrumPad.RedDrum;
                    flags &= ~MoonNote.Flags.ProDrums_Cymbal;
                }
            }

            if ((flags & MoonNote.Flags.ProDrums_Cymbal) !== 0) {
                switch (pad) {
                    case FourLaneDrumPad.YellowDrum: pad = FourLaneDrumPad.YellowCymbal; break;
                    case FourLaneDrumPad.BlueDrum: pad = FourLaneDrumPad.BlueCymbal; break;
                    case FourLaneDrumPad.GreenDrum: pad = FourLaneDrumPad.GreenCymbal; break;
                    default: throw new Error(`Cannot mark pad ${pad} as a cymbal!`);
                }
            }
        }
        return pad;
    }
}

function getFiveFretGuitarFret(moonNote) {
    switch (moonNote.guitarFret) {
        case MoonNote.GuitarFret.Open: return FiveFretGuitarFret.Open;
        case MoonNote.GuitarFret.Green: return FiveFretGuitarFret.Green;
        case MoonNote.GuitarFret.Red: return FiveFretGuitarFret.Red;
        case MoonNote.GuitarFret.Yellow: return FiveFretGuitarFret.Yellow;
        case MoonNote.GuitarFret.Blue: return FiveFretGuitarFret.Blue;
        case MoonNote.GuitarFret.Orange: return FiveFretGuitarFret.Orange;
        default: throw new Error(`Invalid Moonscraper guitar fret ${moonNote.guitarFret}!`);
    }
}

function getSixFretGuitarFret(moonNote) {
    const G = MoonNote.GHLiveGuitarFret;
    switch (moonNote.ghliveGuitarFret) {
        case G.Open: return SixFretGuitarFret.Open;
        case G.Black1: return SixFretGuitarFret.Black1;
        case G.Black2: return SixFretGuitarFret.Black2;
        case G.Black3: return SixFretGuitarFret.Black3;
        case G.White1: return SixFretGuitarFret.White1;
        case G.White2: return SixFretGuitarFret.White2;
        case G.White3: return SixFretGuitarFret.White3;
        default: throw new Error(`Invalid Moonscraper guitar fret ${moonNote.ghliveGuitarFret}!`);
    }
}

function getStemFiveLane(pad) {
    switch (pad) {
        case FiveLaneDrumPad.Kick: return DrumStem.Kick;
        case FiveLaneDrumPad.Red: return DrumStem.Snare;
        case FiveLaneDrumPad.Blue: return DrumStem.Toms;
        case FiveLaneDrumPad.Green: return DrumStem.Toms;
        default: return DrumStem.Else;
    }
}

function moonNoteToFiveLane(moonNote) {
    switch (moonNote.drumPad) {
        case MoonNote.DrumPad.Kick: return FiveLaneDrumPad.Kick;
        case MoonNote.DrumPad.Red: return FiveLaneDrumPad.Red;
        case MoonNote.DrumPad.Yellow: return FiveLaneDrumPad.Yellow;
        case MoonNote.DrumPad.Blue: return FiveLaneDrumPad.Blue;
        case MoonNote.DrumPad.Orange: return FiveLaneDrumPad.Orange;
        case MoonNote.DrumPad.Green: return FiveLaneDrumPad.Green;
        default: throw new Error(`Invalid Moonscraper drum pad ${moonNote.drumPad}!`);
    }
}

function getDrumNoteType(moonNote) {
    let noteType = DrumNoteType.Neutral;
    if ((moonNote.flags & MoonNote.Flags.ProDrums_Accent) !== 0) noteType = DrumNoteType.Accent;
    else if ((moonNote.flags & MoonNote.Flags.ProDrums_Ghost) !== 0) noteType = DrumNoteType.Ghost;
    return noteType;
}

// MoonSongLoader.IsEligibleForDrumTrill (passed to GetGeneralFlags, which ignores it)
function isEligibleForDrumTrill(moonNote) {
    let numberOfHandGems = 0;
    let currentNote = moonNote;
    while (currentNote != null && currentNote.tick === moonNote.tick) {
        if (currentNote.drumPad !== MoonNote.DrumPad.Kick) {
            numberOfHandGems++;
            if (numberOfHandGems > 1) return false;
        }
        currentNote = currentNote.previous;
    }
    currentNote = moonNote.next;
    while (currentNote != null && currentNote.tick === moonNote.tick) {
        if (currentNote.drumPad !== MoonNote.DrumPad.Kick) {
            numberOfHandGems++;
            if (numberOfHandGems > 1) return false;
        }
        currentNote = currentNote.next;
    }
    return true;
}

// ---- Guitar final pass ----

function guitarFinalPass(chart) {
    let noteIndex = 0;
    if (chart.phrases.length === 0 || chart.notes.length === 0) return;

    for (let phraseIndex = 0; phraseIndex < chart.phrases.length; phraseIndex++) {
        const phrase = chart.phrases[phraseIndex];
        if (phrase.type !== PhraseType.TremoloLane && phrase.type !== PhraseType.TrillLane) continue;

        const res = getNotesInLanePhrase(chart.phrases, phraseIndex, chart.notes, noteIndex, false);
        const notesInPhrase = res.notes;
        noteIndex = res.nextIndex;

        let laneNotes;
        if (phrase.type === PhraseType.TremoloLane) {
            laneNotes = getGuitarTremoloNotes(notesInPhrase);
        } else if (chart.difficulty === Difficulty.Beginner) {
            laneNotes = getGuitarTremoloNotes(notesInPhrase);
        } else {
            laneNotes = getGuitarTrillNotes(notesInPhrase);
        }

        if (laneNotes.length > 0) {
            for (const startChild of laneNotes[0].allNotes) startChild.activateFlag(NoteFlags.LaneStart);

            for (let i = 0; i < laneNotes.length - 1; i++) {
                for (const child of laneNotes[i].allNotes) {
                    child.tickLength = 0;
                    child.timeLength = 0;
                }
            }

            for (const endChild of laneNotes[laneNotes.length - 1].allNotes) endChild.activateFlag(NoteFlags.LaneEnd);
        }
    }
}

function getGuitarTremoloNotes(notesInPhrase) {
    const addToTremolo = (note, tremolo) => {
        for (const child of note.allNotes) child.activateFlag(NoteFlags.Tremolo);
        tremolo.push(note);
    };

    const tremoloNotes = [];
    if (notesInPhrase.length < 2 || notesInPhrase[0].noteMask !== notesInPhrase[1].noteMask) return tremoloNotes;

    addToTremolo(notesInPhrase[0], tremoloNotes);
    addToTremolo(notesInPhrase[1], tremoloNotes);
    for (let i = 2; i < notesInPhrase.length; i++) {
        const note = notesInPhrase[i];
        if (notesInPhrase[i].noteMask !== notesInPhrase[0].noteMask) break;
        addToTremolo(note, tremoloNotes);
    }
    return tremoloNotes;
}

function getGuitarTrillNotes(notesInPhrase) {
    const trillNotes = [];
    if (notesInPhrase.length < 3) return trillNotes;
    if (notesInPhrase[0].isChord || notesInPhrase[1].isChord) return trillNotes;
    if (notesInPhrase[0].noteMask === notesInPhrase[1].noteMask) return trillNotes;
    if (notesInPhrase[0].noteMask !== notesInPhrase[2].noteMask) return trillNotes;

    notesInPhrase[0].activateFlag(NoteFlags.Trill);
    notesInPhrase[1].activateFlag(NoteFlags.Trill);
    notesInPhrase[2].activateFlag(NoteFlags.Trill);
    trillNotes.push(notesInPhrase[0], notesInPhrase[1], notesInPhrase[2]);

    let mask = notesInPhrase[0].noteMask;
    let otherMask = notesInPhrase[1].noteMask;
    for (let i = 3; i < notesInPhrase.length; i++) {
        const note = notesInPhrase[i];
        if (note.noteMask === otherMask) {
            note.activateFlag(NoteFlags.Trill);
            trillNotes.push(note);
        } else {
            break;
        }
        [mask, otherMask] = [otherMask, mask];
    }
    return trillNotes;
}

// ---- Drums final pass ----

function drumsFinalPass(chart) {
    let noteIndex = 0;
    const beginner = chart.difficulty === Difficulty.Beginner;

    if (chart.phrases.length === 0 || chart.notes.length === 0) return;

    for (let phraseIndex = 0; phraseIndex < chart.phrases.length; phraseIndex++) {
        const phrase = chart.phrases[phraseIndex];
        if (phrase.type !== PhraseType.TremoloLane && phrase.type !== PhraseType.TrillLane &&
            phrase.type !== PhraseType.KickLane) {
            continue;
        }

        const res = getNotesInLanePhrase(chart.phrases, phraseIndex, chart.notes, noteIndex, true);
        const notesInPhrase = res.notes;
        noteIndex = res.nextIndex;

        const fourLane = chart.instrument === Instrument.FourLaneDrums || chart.instrument === Instrument.ProDrums;

        let laneNotes;
        if (beginner) {
            laneNotes = getDrumTremoloNotes(notesInPhrase, fourLane);
        } else {
            switch (phrase.type) {
                case PhraseType.TremoloLane: laneNotes = getDrumTremoloNotes(notesInPhrase, fourLane); break;
                case PhraseType.TrillLane: laneNotes = getDrumTrillNotes(notesInPhrase, fourLane); break;
                case PhraseType.KickLane: laneNotes = getKickLaneNotes(notesInPhrase, fourLane); break;
                default: throw new Error("Unreachable.");
            }
        }

        if (laneNotes.length > 0) {
            if (phrase.type === PhraseType.KickLane) {
                laneNotes[0].activateDrumFlag(DrumNoteFlags.KickLaneStart);
                laneNotes[laneNotes.length - 1].activateDrumFlag(DrumNoteFlags.KickLaneEnd);
            } else {
                laneNotes[0].activateFlag(NoteFlags.LaneStart);
                laneNotes[laneNotes.length - 1].activateFlag(NoteFlags.LaneEnd);
            }
        }
    }

    if (chart.difficulty === Difficulty.Beginner) {
        let inRegularLane = false;
        let inKickLane = false;
        for (const note of chart.notes) {
            if (note.isLaneStart) {
                inRegularLane = true;
                if (inKickLane) note.clearFlag(NoteFlags.LaneStart);
            }
            if (note.isKickLaneStart) {
                inKickLane = true;
                note.clearDrumFlag(DrumNoteFlags.KickLaneStart);
                if (!inRegularLane) note.activateFlag(NoteFlags.LaneStart);
            }
            if (note.isLaneEnd) {
                inRegularLane = false;
                if (inKickLane) note.clearFlag(NoteFlags.LaneEnd);
            }
            if (note.isKickLaneEnd) {
                inKickLane = false;
                note.clearDrumFlag(DrumNoteFlags.KickLaneEnd);
                if (!inRegularLane) note.activateFlag(NoteFlags.LaneEnd);
            }
        }
    }
}

function getDrumTremoloNotes(notesInPhrase, fourLane) {
    const tremoloNotes = [];
    const tremoloPad = getDrumTremoloPad(notesInPhrase, fourLane);
    if (tremoloPad !== null) {
        const counterpart = fourLane ? otherPadOfSameColor(tremoloPad) : null;
        for (let i = 0; i < notesInPhrase.length; i++) {
            const note = notesInPhrase[i];
            for (const child of note.allNotes) {
                if (counterpart !== null && child.pad === counterpart) return tremoloNotes;
                if (child.pad === tremoloPad) {
                    child.activateFlag(NoteFlags.Tremolo);
                    tremoloNotes.push(child);
                }
            }
        }
    }
    return tremoloNotes;
}

function getDrumTremoloPad(notesInPhrase, fourLane) {
    const kick = fourLane ? FourLaneDrumPad.Kick : FiveLaneDrumPad.Kick;
    if (notesInPhrase.length < 2) return null;

    const candidatePads = [];
    for (const child of notesInPhrase[0].allNotes) {
        if (child.pad !== kick) candidatePads.push(child.pad);
    }

    if (candidatePads.length === 1) {
        const other = fourLane ? otherPadOfSameColor(candidatePads[0]) : null;
        for (let i = 1; i < notesInPhrase.length; i++) {
            for (const child of notesInPhrase[i].allNotes) {
                if (other !== null && other === child.pad) return null;
                if (candidatePads[0] === child.pad) return candidatePads[0];
            }
        }
        return null;
    } else if (candidatePads.length > 1) {
        for (let i = 1; i < notesInPhrase.length; i++) {
            const repeatedCandidatePads = [];
            for (const child of notesInPhrase[i].allNotes) {
                if (candidatePads.includes(child.pad)) {
                    repeatedCandidatePads.push(child.pad);
                } else if (fourLane) {
                    const other = otherPadOfSameColor(child.pad);
                    if (other !== null) {
                        const idx = candidatePads.indexOf(other);
                        if (idx >= 0) candidatePads.splice(idx, 1);
                    }
                }
            }
            if (repeatedCandidatePads.length === 1) return repeatedCandidatePads[0];
        }
        return null;
    }
    return null;
}

function getDrumTrillNotes(notesInPhrase, fourLane) {
    const kick = fourLane ? FourLaneDrumPad.Kick : FiveLaneDrumPad.Kick;
    const trillNotes = [];
    const trillPads = getDrumTrillPads(notesInPhrase, fourLane);
    if (trillPads !== null) {
        const trillPad1 = trillPads.pad1;
        const trillPad2 = trillPads.pad2;
        for (const note of notesInPhrase) {
            for (const child of note.allNotes) {
                if (child.pad === kick) continue;
                if (child.pad !== trillPad1 && child.pad !== trillPad2) return trillNotes;
                if (trillNotes.length > 0 && child.pad === trillNotes[trillNotes.length - 1].pad) return trillNotes;
            }
            for (const child of note.allNotes) {
                if (child.pad !== kick) {
                    child.activateFlag(NoteFlags.Trill);
                    trillNotes.push(child);
                    break;
                }
            }
        }
    }
    return trillNotes;
}

function getDrumTrillPads(notesInPhrase, fourLane) {
    const kick = fourLane ? FourLaneDrumPad.Kick : FiveLaneDrumPad.Kick;
    if (notesInPhrase.length < 3) return null;

    let pad1 = null;
    for (const child of notesInPhrase[0].allNotes) {
        if (child.pad === kick) continue;
        if (pad1 !== null) return null;
        pad1 = child.pad;
    }
    if (pad1 === null) return null;

    let pad2 = null;
    let noteRef = notesInPhrase[1];
    while (noteRef != null && pad2 === null) {
        if (noteRef.nextNote == null) return null;
        if (!noteRef.isChord && noteRef.pad === kick) {
            noteRef = noteRef.nextNote;
            continue;
        }
        for (const child of noteRef.allNotes) {
            if (child.pad === kick) continue;
            if (pad2 !== null) return null;
            if (child.pad === pad1) return null;
            if (fourLane) {
                const other = otherPadOfSameColor(pad1);
                if (other !== null && child.pad === other) return null;
            }
            pad2 = child.pad;
        }
    }
    if (pad2 === null) return null;

    for (let i = 2; i < notesInPhrase.length; i++) {
        noteRef = notesInPhrase[i];
        if (!noteRef.isChord && noteRef.pad === kick) continue;
        for (const child of noteRef.allNotes) {
            if (child.pad === kick) continue;
            if (child.pad !== pad1) return null;
        }
        return { pad1, pad2 };
    }
    return null;
}

function getKickLaneNotes(notesInPhrase, fourLane) {
    const kickLaneNotes = [];
    const kickPad = fourLane ? FourLaneDrumPad.Kick : FiveLaneDrumPad.Kick;
    for (let i = 0; i < notesInPhrase.length; i++) {
        for (const child of notesInPhrase[i].allNotes) {
            if (child.pad === kickPad) kickLaneNotes.push(child);
        }
    }
    if (kickLaneNotes.length > 1) {
        for (const n of kickLaneNotes) n.activateDrumFlag(DrumNoteFlags.KickLane);
        return kickLaneNotes;
    }
    return [];
}
