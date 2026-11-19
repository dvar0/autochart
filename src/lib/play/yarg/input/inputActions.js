// Ported from YARG.Core Input/InputActions.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).

// !DO NOT MODIFY THE VALUES OR ORDER OF THESE ENUMS!

export const MenuAction = Object.freeze({
    Green: 0,
    Red: 1,
    Yellow: 2,
    Blue: 3,
    Orange: 4,

    Up: 5,
    Down: 6,
    Left: 7,
    Right: 8,

    Start: 9,
    Select: 10,
    Search: 11,
    SelectArtist: 12,
});

export const GuitarAction = Object.freeze({
    Fret1: 0,
    Fret2: 1,
    Fret3: 2,
    Fret4: 3,
    Fret5: 4,
    Fret6: 5,

    StrumUp: 6,
    StrumDown: 7,

    Whammy: 8,
    StarPower: 9,

    Fret11: 10,
    Fret12: 11,
    Fret13: 12,
    Fret14: 13,
    Fret15: 14,

    GreenFret: 0,
    RedFret: 1,
    YellowFret: 2,
    BlueFret: 3,
    OrangeFret: 4,

    Black1Fret: 0,
    Black2Fret: 1,
    Black3Fret: 2,
    White1Fret: 3,
    White2Fret: 4,
    White3Fret: 5,

    SoloGreenFret: 10,
    SoloRedFret: 11,
    SoloYellowFret: 12,
    SoloBlueFret: 13,
    SoloOrangeFret: 14,
});

export const ProGuitarAction = Object.freeze({
    String1_Fret: 0,
    String2_Fret: 1,
    String3_Fret: 2,
    String4_Fret: 3,
    String5_Fret: 4,
    String6_Fret: 5,

    String1_Strum: 6,
    String2_Strum: 7,
    String3_Strum: 8,
    String4_Strum: 9,
    String5_Strum: 10,
    String6_Strum: 11,

    StarPower: 12,
});

export const ProKeysAction = Object.freeze({
    Key1: 0,
    Key2: 1,
    Key3: 2,
    Key4: 3,
    Key5: 4,
    Key6: 5,
    Key7: 6,
    Key8: 7,
    Key9: 8,
    Key10: 9,
    Key11: 10,
    Key12: 11,
    Key13: 12,
    Key14: 13,
    Key15: 14,
    Key16: 15,
    Key17: 16,
    Key18: 17,
    Key19: 18,
    Key20: 19,
    Key21: 20,
    Key22: 21,
    Key23: 22,
    Key24: 23,
    Key25: 24,

    StarPower: 25,
    TouchEffects: 26,

    OpenNote: 27,
    GreenKey: 28,
    RedKey: 29,
    YellowKey: 30,
    BlueKey: 31,
    OrangeKey: 32,
});

export const DrumsAction = Object.freeze({
    Drum1: 0,
    Drum2: 1,
    Drum3: 2,
    Drum4: 3,

    Cymbal1: 4,
    Cymbal2: 5,
    Cymbal3: 6,

    Kick: 7,

    RedDrum: 0,
    YellowDrum: 1,
    BlueDrum: 2,
    GreenDrum: 3,

    YellowCymbal: 4,
    OrangeCymbal: 5,
    BlueCymbal: 5,
    GreenCymbal: 6,

    // The (not real) wildcard pad, needed for the bot to be able to activate wildcard notes
    WildcardPad: 13,
});

export const EliteDrumsAction = Object.freeze({
    Kick: 0,

    EliteStomp: 1,
    EliteSplash: 2,
    EliteSnare: 3,
    EliteClosedHiHat: 4,
    EliteSizzleHiHat: 5,
    EliteOpenHiHat: 6,
    EliteLeftCrash: 7,
    EliteTom1: 8,
    EliteTom2: 9,
    EliteTom3: 10,
    EliteRide: 11,
    EliteRightCrash: 12,

    // The (not real) wildcard pad, needed for the bot to be able to activate wildcard notes
    WildcardPad: 13,

    FourLaneRedDrum: 100,
    FourLaneYellowDrum: 101,
    FourLaneBlueDrum: 102,
    FourLaneGreenDrum: 103,
    FourLaneYellowCymbal: 104,
    FourLaneBlueCymbal: 105,
    FourLaneGreenCymbal: 106,

    FiveLaneRedDrum: 107,
    FiveLaneBlueDrum: 108,
    FiveLaneGreenDrum: 109,
    FiveLaneYellowCymbal: 110,
    FiveLaneOrangeCymbal: 111,
});

export const VocalsAction = Object.freeze({
    Pitch: 0,
    Hit: 1,
    StarPower: 2,
});
