// Ported from YARG.Core Chart/Tracks/InstrumentTrack.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).
// Animation events/tracks are not ported. The constructors collapse into (instrument, difficulties?)
// where difficulties is a Map<Difficulty, InstrumentDifficulty> (insertion order = C# Dictionary order);
// the clone constructor is the static fromInstrumentTrack.
// TryGetDifficulty(out track) returns the track or null (tryGetDifficulty).

import { InstrumentDifficulty } from "./instrumentDifficulty.js";

export class InstrumentTrack {
    constructor(instrument, difficulties = null) {
        this.instrument = instrument;
        this._difficulties = difficulties ?? new Map();
    }

    static fromInstrumentTrack(other) {
        const t = new InstrumentTrack(other.instrument);
        for (const [difficulty, diffTrack] of other._difficulties) {
            t._difficulties.set(difficulty, diffTrack.clone());
        }
        return t;
    }

    get isEmpty() {
        for (const d of this._difficulties.values()) {
            if (!d.isEmpty) return false;
        }
        return true;
    }

    hasDifficulty(difficulty) { return this._difficulties.has(difficulty); }

    addDifficulty(difficulty, track) {
        if (this._difficulties.has(difficulty)) throw new Error("An item with the same key has already been added.");
        this._difficulties.set(difficulty, track);
    }

    removeDifficulty(difficulty) { this._difficulties.delete(difficulty); }

    getDifficulty(difficulty) {
        const d = this._difficulties.get(difficulty);
        if (d === undefined) throw new Error(`The given key '${difficulty}' was not present in the dictionary.`);
        return d;
    }

    tryGetDifficulty(difficulty) { return this._difficulties.get(difficulty) ?? null; }

    firstDifficulty() {
        for (const d of this._difficulties.values()) return d;
        throw new Error("Sequence contains no elements");
    }

    getStartTime() {
        let t = Number.MAX_VALUE;
        for (const d of this._difficulties.values()) t = Math.min(d.getStartTime(), t);
        return t;
    }

    getEndTime() {
        let t = 0;
        for (const d of this._difficulties.values()) t = Math.max(d.getEndTime(), t);
        return t;
    }

    getFirstNoteStartTime() {
        let t = Number.MAX_VALUE;
        for (const d of this._difficulties.values()) t = Math.min(d.getFirstNoteStartTime() ?? Number.MAX_VALUE, t);
        return t;
    }

    getLastNoteEndTime() {
        let t = 0;
        for (const d of this._difficulties.values()) t = Math.max(d.getLastNoteEndTime(), t);
        return t;
    }

    getFirstTick() {
        let t = 0;
        for (const d of this._difficulties.values()) t = Math.min(d.getFirstTick(), t);
        return t;
    }

    getLastTick() {
        let t = 0;
        for (const d of this._difficulties.values()) t = Math.max(d.getLastTick(), t);
        return t;
    }

    clone() {
        return InstrumentTrack.fromInstrumentTrack(this);
    }
}

export { InstrumentDifficulty };
