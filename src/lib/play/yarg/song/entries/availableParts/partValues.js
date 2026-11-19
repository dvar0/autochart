// Ported from YARG.Core Song/Entries/AvailableParts/PartValues.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).
// The C# struct overlays SubTracks (byte) and Difficulties (DifficultyMask) on the same byte, so both are
// one field here (`bits`). Copy semantics: clone().

import { Difficulty, DifficultyMask } from "../../../instrumentEnums.js";

export class PartValues {
    constructor() {
        this.bits = 0; // SubTracks == Difficulties
        this.intensity = -1;
    }

    get subTracks() { return this.bits; }
    set subTracks(v) { this.bits = v & 0xFF; }
    get difficulties() { return this.bits; }
    set difficulties(v) { this.bits = v & 0xFF; }

    clone() {
        const p = new PartValues();
        p.bits = this.bits;
        p.intensity = this.intensity;
        return p;
    }

    // this[Difficulty]
    hasDifficulty(difficulty) {
        if (difficulty < Difficulty.Beginner || difficulty > Difficulty.ExpertPlus) {
            throw new Error("Difficulty out of range");
        }
        return ((1 << difficulty) & this.bits) > 0;
    }

    // this[int subTrack]
    hasSubTrack(subTrack) {
        if (subTrack >= 8) throw new Error("Subtrack out of range");
        return ((1 << subTrack) & this.bits) > 0;
    }

    activateSubtrack(subTrack) {
        this.bits = (this.bits | (1 << subTrack)) & 0xFF;
    }

    activateDifficulty(difficulty) {
        const mask = 1 << difficulty;
        this.bits = (this.bits | mask | (((mask & DifficultyMask.Easy) & 0xFF) >> 1)) & 0xFF;
    }

    isActive() { return this.bits > 0; }
}
