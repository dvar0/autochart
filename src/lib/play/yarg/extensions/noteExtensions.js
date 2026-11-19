// Ported from YARG.Core Extensions/NoteExtensions.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).
// Only OtherPadOfSameColor is ported; ToFret and ToAction depend on the input action enums,
// which belong to the engine side.

import { FourLaneDrumPad } from "../chart/notes/drumNote.js";

// FourLaneDrumPad? -> pad number or null
export function otherPadOfSameColor(pad) {
    switch (pad) {
        case FourLaneDrumPad.YellowCymbal: return FourLaneDrumPad.YellowDrum;
        case FourLaneDrumPad.YellowDrum: return FourLaneDrumPad.YellowCymbal;
        case FourLaneDrumPad.BlueCymbal: return FourLaneDrumPad.BlueDrum;
        case FourLaneDrumPad.BlueDrum: return FourLaneDrumPad.BlueCymbal;
        case FourLaneDrumPad.GreenCymbal: return FourLaneDrumPad.GreenDrum;
        case FourLaneDrumPad.GreenDrum: return FourLaneDrumPad.GreenCymbal;
        default: return null;
    }
}
