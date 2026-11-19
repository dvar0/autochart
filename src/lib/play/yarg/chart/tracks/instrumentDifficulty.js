// Ported from YARG.Core Chart/Tracks/InstrumentDifficulty.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).
// The four C# constructors collapse into one: (instrument, difficulty, notes?, phrases?, text?, shifts?)
// with the clone constructor as the static fromInstrumentDifficulty.

import * as CE from "../events/chartEventExtensions.js";
import { duplicate } from "../../extensions/collectionExtensions.js";

export class InstrumentDifficulty {
    constructor(instrument, difficulty, notes = null, phrases = null, text = null, shifts = null) {
        this.instrument = instrument;
        this.difficulty = difficulty;
        this.notes = notes ?? [];
        this.phrases = phrases ?? [];
        this.textEvents = text ?? [];
        this.rangeShiftEvents = shifts ?? [];
    }

    static fromInstrumentDifficulty(other) {
        return new InstrumentDifficulty(other.instrument, other.difficulty, CE.duplicateNotes(other.notes),
            duplicate(other.phrases), duplicate(other.textEvents), duplicate(other.rangeShiftEvents));
    }

    get isEmpty() {
        return this.notes.length === 0 && this.phrases.length === 0 && this.textEvents.length === 0;
    }

    getStartTime() {
        let total = Number.MAX_VALUE;
        total = Math.min(CE.getStartTime(this.notes), total);
        total = Math.min(CE.getStartTime(this.phrases), total);
        total = Math.min(CE.getStartTime(this.textEvents), total);
        return total;
    }

    getEndTime() {
        let total = 0;
        total = Math.max(CE.getNoteEndTime(this.notes), total);
        total = Math.max(CE.getEndTime(this.phrases), total);
        total = Math.max(CE.getEndTime(this.textEvents), total);
        return total;
    }

    getFirstNoteStartTime() {
        return CE.getStartTime(this.notes);
    }

    getLastNoteEndTime() {
        return CE.getNoteEndTime(this.notes);
    }

    getFirstTick() {
        let total = 0;
        total = Math.min(CE.getFirstTick(this.notes), total);
        total = Math.min(CE.getFirstTick(this.phrases), total);
        total = Math.min(CE.getFirstTick(this.textEvents), total);
        return total;
    }

    getLastTick() {
        let total = 0;
        total = Math.max(CE.getLastTick(this.notes), total);
        total = Math.max(CE.getLastTick(this.phrases), total);
        total = Math.max(CE.getLastTick(this.textEvents), total);
        return total;
    }

    clone() {
        return InstrumentDifficulty.fromInstrumentDifficulty(this);
    }

    getTotalNoteCount() {
        let count = 0;
        for (const note of this.notes) count += note.childNotes.length + 1;
        return count;
    }
}
