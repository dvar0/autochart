// Ported from YARG.Core Chart/Events/Phrase.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).

import { ChartEvent } from "./chartEvent.js";

export const PhraseType = Object.freeze({
    StarPower: 0,
    TremoloLane: 1,
    TrillLane: 2,
    DrumFill: 3,
    VersusPlayer1: 4,
    VersusPlayer2: 5,
    Solo: 6,
    BigRockEnding: 7,
    Coda: 8,
    ProKeys_RangeShift0: 9,
    ProKeys_RangeShift1: 10,
    ProKeys_RangeShift2: 11,
    ProKeys_RangeShift3: 12,
    ProKeys_RangeShift4: 13,
    ProKeys_RangeShift5: 14,
    EliteDrums_RightCrashLane: 15,
    EliteDrums_RideLane: 16,
    EliteDrums_Tom3Lane: 17,
    EliteDrums_Tom2Lane: 18,
    EliteDrums_Tom1Lane: 19,
    EliteDrums_LeftCrashLane: 20,
    EliteDrums_HiHatLane: 21,
    EliteDrums_SnareLane: 22,
    EliteDrums_KickLane: 23,
    EliteDrums_HatPedalLane: 24,
    EliteDrums_DiscoFlip: 25,
    KickLane: 26,
});

export class Phrase extends ChartEvent {
    constructor(type, time, timeLength, tick, tickLength) {
        super(time, timeLength, tick, tickLength);
        this.type = type;
    }

    clone() {
        return new Phrase(this.type, this.time, this.timeLength, this.tick, this.tickLength);
    }
}
