// Ported from YARG.Core's Moonscraper chart parser Events/MoonPhrase.cs (BSD-3-Clause, Alexander Ong).
// GetCappedLengthForPos is not ported (editor-only, unused by the loader).

import { MoonObject } from "./moonObject.js";

export class MoonPhrase extends MoonObject {
    static Type = Object.freeze({
        Starpower: 0,
        Solo: 1,
        Versus_Player1: 2,
        Versus_Player2: 3,
        TremoloLane: 4,
        TrillLane: 5,
        BigRockEnding: 6,
        Coda: 7,
        ProDrums_Activation: 8,
        ProDrums_KickLane: 9,
        Vocals_ScoringPhrase: 10,
        Vocals_StaticLyricPhrase: 11,
        Vocals_PercussionPhrase: 12,
        Vocals_RangeShift: 13,
        Vocals_LyricShift: 14,
        ProKeys_RangeShift0: 15,
        ProKeys_RangeShift1: 16,
        ProKeys_RangeShift2: 17,
        ProKeys_RangeShift3: 18,
        ProKeys_RangeShift4: 19,
        ProKeys_RangeShift5: 20,
        ProKeys_Glissando: 21,
        EliteDrums_RightCrashLane: 22,
        EliteDrums_RideLane: 23,
        EliteDrums_Tom3Lane: 24,
        EliteDrums_Tom2Lane: 25,
        EliteDrums_Tom1Lane: 26,
        EliteDrums_LeftCrashLane: 27,
        EliteDrums_HiHatLane: 28,
        EliteDrums_SnareLane: 29,
        EliteDrums_KickLane: 30,
        EliteDrums_HatPedalLane: 31,
        EliteDrums_DiscoFlip: 32,
    });

    constructor(position, length, type) {
        super(MoonObject.ID.Phrase, position);
        this.length = length >>> 0;
        this.type = type;
    }

    valueEquals(obj) {
        const baseEq = super.valueEquals(obj);
        if (!baseEq || !(obj instanceof MoonPhrase)) return baseEq;
        return this.type === obj.type;
    }

    insertionCompareTo(obj) {
        const baseComp = super.insertionCompareTo(obj);
        if (baseComp !== 0 || !(obj instanceof MoonPhrase)) return baseComp;
        return this.type < obj.type ? -1 : this.type > obj.type ? 1 : 0;
    }

    cloneImpl() {
        return new MoonPhrase(this.tick, this.length, this.type);
    }
}
