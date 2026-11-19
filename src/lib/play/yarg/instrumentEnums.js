// Ported from YARG.Core InstrumentEnums.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).
// Only the enums and the helpers the chart loader and engine use are ported.

export const GameMode = Object.freeze({
    FiveFretGuitar: 0,
    SixFretGuitar: 1,
    FourLaneDrums: 5,
    FiveLaneDrums: 6,
    EliteDrums: 7,
    ProGuitar: 10,
    ProKeys: 11,
    Vocals: 15,
});

export const Instrument = Object.freeze({
    FiveFretGuitar: 0,
    FiveFretBass: 1,
    FiveFretRhythm: 2,
    FiveFretCoopGuitar: 3,
    Keys: 4,
    SixFretGuitar: 10,
    SixFretBass: 11,
    SixFretRhythm: 12,
    SixFretCoopGuitar: 13,
    FourLaneDrums: 20,
    ProDrums: 21,
    FiveLaneDrums: 22,
    EliteDrums: 23,
    ProGuitar_17Fret: 30,
    ProGuitar_22Fret: 31,
    ProBass_17Fret: 32,
    ProBass_22Fret: 33,
    ProKeys: 34,
    Vocals: 40,
    Harmony: 41,
    Band: 255,
});

export const Difficulty = Object.freeze({
    Beginner: 0,
    Easy: 1,
    Medium: 2,
    Hard: 3,
    Expert: 4,
    ExpertPlus: 5,
});

export const DifficultyMask = Object.freeze({
    None: 0,
    Beginner: 1 << Difficulty.Beginner,
    Easy: 1 << Difficulty.Easy,
    Medium: 1 << Difficulty.Medium,
    Hard: 1 << Difficulty.Hard,
    Expert: 1 << Difficulty.Expert,
    ExpertPlus: 1 << Difficulty.ExpertPlus,
    All: 63,
});

export const StarPowerActivationType = Object.freeze({
    Freestyle: 0,
    RightmostLane: 1,
    RightmostNote: 2,
    AllNotes: 3,
});

// ChartEnumExtensions (extension methods become free functions)

export function toFiveFretEquivalent(instrument) {
    switch (instrument) {
        case Instrument.SixFretGuitar: return Instrument.FiveFretGuitar;
        case Instrument.SixFretBass: return Instrument.FiveFretBass;
        case Instrument.SixFretRhythm: return Instrument.FiveFretRhythm;
        case Instrument.SixFretCoopGuitar: return Instrument.FiveFretCoopGuitar;
        default: return instrument;
    }
}

export function isSixFret(instrument) {
    return instrument === Instrument.SixFretGuitar || instrument === Instrument.SixFretBass
        || instrument === Instrument.SixFretRhythm || instrument === Instrument.SixFretCoopGuitar;
}

export function toNativeGameMode(instrument) {
    switch (instrument) {
        case Instrument.FiveFretGuitar:
        case Instrument.FiveFretBass:
        case Instrument.FiveFretRhythm:
        case Instrument.FiveFretCoopGuitar:
        case Instrument.Keys:
            return GameMode.FiveFretGuitar;
        case Instrument.SixFretGuitar:
        case Instrument.SixFretBass:
        case Instrument.SixFretRhythm:
        case Instrument.SixFretCoopGuitar:
            return GameMode.SixFretGuitar;
        case Instrument.FourLaneDrums:
        case Instrument.ProDrums:
            return GameMode.FourLaneDrums;
        case Instrument.FiveLaneDrums:
            return GameMode.FiveLaneDrums;
        case Instrument.EliteDrums:
            return GameMode.EliteDrums;
        case Instrument.ProGuitar_17Fret:
        case Instrument.ProGuitar_22Fret:
        case Instrument.ProBass_17Fret:
        case Instrument.ProBass_22Fret:
            return GameMode.ProGuitar;
        case Instrument.ProKeys:
            return GameMode.ProKeys;
        case Instrument.Vocals:
        case Instrument.Harmony:
            return GameMode.Vocals;
        default:
            throw new Error(`Unhandled instrument ${instrument}!`);
    }
}

export function toDifficultyMask(difficulty) {
    return 1 << difficulty;
}

export function toDifficulty(mask) {
    switch (mask) {
        case DifficultyMask.Beginner: return Difficulty.Beginner;
        case DifficultyMask.Easy: return Difficulty.Easy;
        case DifficultyMask.Medium: return Difficulty.Medium;
        case DifficultyMask.Hard: return Difficulty.Hard;
        case DifficultyMask.Expert: return Difficulty.Expert;
        case DifficultyMask.ExpertPlus: return Difficulty.ExpertPlus;
        default:
            throw new Error(`Cannot convert difficulty mask ${mask} into a single difficulty!`);
    }
}
