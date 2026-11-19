// Ported from YARG.Core Chart/Notes/GuitarNote.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).
// The FiveLaneKeysAction property is not ported (keys engine is out of scope).
// The three C# constructors taking FiveFretGuitarFret / SixFretGuitarFret / int collapse into one,
// since the enums are plain numbers.

import { Note } from "./note.js";

export const FiveFretGuitarFret = Object.freeze({
    Green: 1,
    Red: 2,
    Yellow: 3,
    Blue: 4,
    Orange: 5,
    Open: 7,
    Wildcard: 8,
});

export const SixFretGuitarFret = Object.freeze({
    Black1: 1,
    Black2: 2,
    Black3: 3,
    White1: 4,
    White2: 5,
    White3: 6,
    Open: 7,
    Wildcard: 8,
});

export const GuitarNoteType = Object.freeze({
    Strum: 0,
    Hopo: 1,
    Tap: 2,
});

export const GuitarNoteFlags = Object.freeze({
    None: 0,
    ExtendedSustain: 1 << 0,
    Disjoint: 1 << 1,
});

export class GuitarNote extends Note {
    constructor(fret, noteType, guitarFlags, flags, time, timeLength, tick, tickLength) {
        super(flags, time, timeLength, tick, tickLength);
        this.fret = fret;
        this.type = noteType;
        this.guitarFlags = this._guitarFlags = guitarFlags;
        this.noteMask = Note.getNoteMask(this.fret);
        this.disjointMask = Note.getNoteMask(this.fret);
    }

    // GuitarNote(GuitarNote other)
    static fromNote(other) {
        const n = new GuitarNote(other.fret, other.type, other._guitarFlags,
            other._flags, other.time, other.timeLength, other.tick, other.tickLength);
        return n;
    }

    get isStrum() { return this.type === GuitarNoteType.Strum; }
    get isHopo() { return this.type === GuitarNoteType.Hopo; }
    get isTap() { return this.type === GuitarNoteType.Tap; }
    get isSustain() { return this.tickLength > 0; }
    get isExtendedSustain() { return (this.guitarFlags & GuitarNoteFlags.ExtendedSustain) !== 0; }
    get isDisjoint() { return (this.guitarFlags & GuitarNoteFlags.Disjoint) !== 0; }
    get laneNote() { return this.noteMask; }

    addChildNote(note) {
        if ((this.noteMask & Note.getNoteMask(note.fret)) !== 0) return;
        super.addChildNote(note);
        this.noteMask |= Note.getNoteMask(note.fret);
    }

    resetNoteState() {
        super.resetNoteState();
        this.guitarFlags = this._guitarFlags;
    }

    copyFlags(other) {
        this._guitarFlags = other._guitarFlags;
        this.guitarFlags = other.guitarFlags;
        this.type = other.type;
    }

    cloneNote() {
        return GuitarNote.fromNote(this);
    }
}
