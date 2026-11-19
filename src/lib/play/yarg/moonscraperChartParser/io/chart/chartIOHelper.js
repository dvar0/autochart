// Ported from YARG.Core's Moonscraper chart parser IO/Chart/ChartIOHelper.cs (BSD-3-Clause, Alexander Ong).
// The dictionaries are JS Maps (insertion order kept, as the C# Dictionary has no removals).

import { MoonNote } from "../../events/moonNote.js";
import { MoonSong } from "../../moonSong.js";

const F = MoonNote.Flags;

export const ChartIOHelper = Object.freeze({
    SECTION_SONG: "Song",
    SECTION_SYNC_TRACK: "SyncTrack",
    SECTION_EVENTS: "Events",

    NOTE_OFFSET_PRO_DRUMS: 64,
    NOTE_OFFSET_INSTRUMENT_PLUS: 32,
    NOTE_OFFSET_DRUMS_ACCENT: 33,
    NOTE_OFFSET_DRUMS_GHOST: 39,

    PHRASE_VERSUS_PLAYER_1: 0,
    PHRASE_VERSUS_PLAYER_2: 1,
    PHRASE_STARPOWER: 2,
    PHRASE_DRUM_FILL: 64,
    PHRASE_TREMOLO_LANE: 65,
    PHRASE_TRILL_LANE: 66,
    PHRASE_KICK_LANE: 67,

    GuitarNoteNumLookup: new Map([
        [0, MoonNote.GuitarFret.Green],
        [1, MoonNote.GuitarFret.Red],
        [2, MoonNote.GuitarFret.Yellow],
        [3, MoonNote.GuitarFret.Blue],
        [4, MoonNote.GuitarFret.Orange],
        [7, MoonNote.GuitarFret.Open],
    ]),

    GuitarFlagNumLookup: new Map([
        [5, F.Forced],
        [6, F.Tap],
    ]),

    DrumNoteNumLookup: new Map([
        [0, MoonNote.DrumPad.Kick],
        [1, MoonNote.DrumPad.Red],
        [2, MoonNote.DrumPad.Yellow],
        [3, MoonNote.DrumPad.Blue],
        [4, MoonNote.DrumPad.Orange],
        [5, MoonNote.DrumPad.Green],
    ]),

    DrumNoteDefaultFlagsLookup: new Map([
        [MoonNote.DrumPad.Kick, F.None],
        [MoonNote.DrumPad.Red, F.None],
        [MoonNote.DrumPad.Yellow, F.None],
        [MoonNote.DrumPad.Blue, F.None],
        [MoonNote.DrumPad.Orange, F.None],
        [MoonNote.DrumPad.Green, F.None],
    ]),

    GhlNoteNumLookup: new Map([
        [0, MoonNote.GHLiveGuitarFret.White1],
        [1, MoonNote.GHLiveGuitarFret.White2],
        [2, MoonNote.GHLiveGuitarFret.White3],
        [3, MoonNote.GHLiveGuitarFret.Black1],
        [4, MoonNote.GHLiveGuitarFret.Black2],
        [8, MoonNote.GHLiveGuitarFret.Black3],
        [7, MoonNote.GHLiveGuitarFret.Open],
    ]),

    TrackNameToTrackDifficultyLookup: new Map([
        ["Easy", MoonSong.Difficulty.Easy],
        ["Medium", MoonSong.Difficulty.Medium],
        ["Hard", MoonSong.Difficulty.Hard],
        ["Expert", MoonSong.Difficulty.Expert],
    ]),

    InstrumentStrToEnumLookup: new Map([
        ["Single", MoonSong.MoonInstrument.Guitar],
        ["DoubleGuitar", MoonSong.MoonInstrument.GuitarCoop],
        ["DoubleBass", MoonSong.MoonInstrument.Bass],
        ["DoubleRhythm", MoonSong.MoonInstrument.Rhythm],
        ["Drums", MoonSong.MoonInstrument.Drums],
        ["Keyboard", MoonSong.MoonInstrument.Keys],
        ["GHLGuitar", MoonSong.MoonInstrument.GHLiveGuitar],
        ["GHLBass", MoonSong.MoonInstrument.GHLiveBass],
        ["GHLRhythm", MoonSong.MoonInstrument.GHLiveRhythm],
        ["GHLCoop", MoonSong.MoonInstrument.GHLiveCoop],
    ]),
});
