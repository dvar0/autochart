// Ported from YARG.Core Chart/Notes/Note.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).
// Note<TNote> is one JS class; the generic cloning contract is cloneNote() in the subclass.

import { ChartEvent } from "../events/chartEvent.js";

export const NoteFlags = Object.freeze({
    None: 0,
    StarPower: 1 << 0,
    StarPowerStart: 1 << 1,
    StarPowerEnd: 1 << 2,
    Solo: 1 << 3,
    SoloStart: 1 << 4,
    SoloEnd: 1 << 5,
    Tremolo: 1 << 6,
    Trill: 1 << 7,
    LaneStart: 1 << 8,
    LaneEnd: 1 << 9,
    BigRockEnding: 1 << 10,
    CodaStart: 1 << 11,
    CodaEnd: 1 << 12,
});

export class Note extends ChartEvent {
    constructor(flags, time, timeLength, tick, tickLength) {
        super(time, timeLength, tick, tickLength);
        this._childNotes = [];
        this.flags = this._flags = flags;
        this._originalPreviousNote = null;
        this._originalNextNote = null;
        this.previousNote = null;
        this.nextNote = null;
        this.sustainTicksHeld = 0;
        this.parent = null; // private set in C#; only addChildNote writes it
        this.wasHit = false;
        this.wasMissed = false;
    }

    // Copy constructor body (Note(Note<TNote> other)); subclasses call it from their own copy ctor.
    _copyNoteFrom(other) {
        this.time = other.time;
        this.timeLength = other.timeLength;
        this.tick = other.tick;
        this.tickLength = other.tickLength;
        this.flags = this._flags = other._flags;
    }

    get childNotes() { return this._childNotes; }
    get parentOrSelf() { return this.parent ?? this; }
    get isChord() { return this._childNotes.length > 0; }
    get isParent() { return this.parent == null; }
    get isChild() { return !this.isParent; }

    get isStarPower() { return (this.flags & NoteFlags.StarPower) !== 0; }
    get isStarPowerStart() { return (this.flags & NoteFlags.StarPowerStart) !== 0; }
    get isStarPowerEnd() { return (this.flags & NoteFlags.StarPowerEnd) !== 0; }
    get isSolo() { return (this.flags & NoteFlags.Solo) !== 0; }
    get isSoloStart() { return (this.flags & NoteFlags.SoloStart) !== 0; }
    get isSoloEnd() { return (this.flags & NoteFlags.SoloEnd) !== 0; }
    get isTremolo() { return (this.flags & NoteFlags.Tremolo) !== 0; }
    get isTrill() { return (this.flags & NoteFlags.Trill) !== 0; }
    get isLane() { return this.isTremolo || this.isTrill; }
    get isLaneStart() { return (this.flags & NoteFlags.LaneStart) !== 0; }
    get isLaneEnd() { return (this.flags & NoteFlags.LaneEnd) !== 0; }
    get isAnyLane() { return this.isLane; }
    get isBigRockEnding() { return (this.flags & NoteFlags.BigRockEnding) !== 0; }
    get isCodaStart() { return (this.flags & NoteFlags.CodaStart) !== 0; }
    get isCodaEnd() { return (this.flags & NoteFlags.CodaEnd) !== 0; }
    get laneNote() { return -1; }

    // AllNotesEnumerator: this note, then its children
    get allNotes() {
        const self = this;
        return {
            *[Symbol.iterator]() {
                yield self;
                for (let i = 0; i < self._childNotes.length; i++) yield self._childNotes[i];
            },
        };
    }

    addChildNote(note) {
        if (note.tick !== this.tick) {
            throw new Error("Child note being added is not on the same tick!");
        }
        if (note.childNotes.length > 0) {
            throw new Error("Child note being added has its own children!");
        }
        note.parent = this;
        this._childNotes.push(note);
    }

    setHitState(hit, includeChildren) {
        this.wasHit = hit;
        if (!includeChildren) return;
        for (const child of this._childNotes) child.setHitState(hit, true);
    }

    setMissState(miss, includeChildren) {
        this.wasMissed = miss;
        if (!includeChildren) return;
        for (const child of this._childNotes) child.setMissState(miss, true);
    }

    wasFullyHit() {
        if (!this.wasHit) return false;
        for (const child of this._childNotes) if (!child.wasFullyHit()) return false;
        return true;
    }

    wasFullyMissed() {
        if (!this.wasMissed) return false;
        for (const child of this._childNotes) if (!child.wasFullyMissed()) return false;
        return true;
    }

    wasFullyHitOrMissed() {
        if (!this.wasMissed && !this.wasHit) return false;
        for (const child of this._childNotes) if (!child.wasFullyHitOrMissed()) return false;
        return true;
    }

    overridePreviousNote() {
        if (this._originalPreviousNote != null) {
            throw new Error("Cannot override previous note more than once");
        }
        this._originalPreviousNote = this.previousNote;
        this.previousNote = null;
    }

    overrideNextNote() {
        if (this._originalNextNote != null) {
            throw new Error("Cannot override next note more than once");
        }
        this._originalNextNote = this.nextNote;
        this.nextNote = null;
    }

    resetNoteState() {
        this.flags = this._flags;
        this.wasHit = false;
        this.wasMissed = false;
        this.sustainTicksHeld = 0;
        if (this._originalPreviousNote != null) this.previousNote = this._originalPreviousNote;
        if (this._originalNextNote != null) this.nextNote = this._originalNextNote;
        this._originalPreviousNote = null;
        this._originalNextNote = null;
        for (const child of this._childNotes) child.resetNoteState();
    }

    // protected static GetNoteMask(int)
    static getNoteMask(note) {
        let mask = 1 << note;
        mask >>= 1;
        return mask;
    }

    copyValuesFrom(other) {
        this.time = other.time;
        this.timeLength = other.timeLength;
        this.tick = other.tick;
        this.tickLength = other.tickLength;
        this._flags = other._flags;
        this.flags = other.flags;
        this.copyFlags(other);
    }

    activateFlag(noteFlag) {
        this._flags |= noteFlag;
        this.flags |= noteFlag;
    }

    clearFlag(noteFlag) {
        this._flags &= ~noteFlag;
        this.flags &= ~noteFlag;
    }

    resetFlags() {
        this.flags = this._flags;
    }

    copyFlags(_other) { throw new Error("abstract"); }
    cloneNote() { throw new Error("abstract"); }

    clone() {
        const newNote = this.cloneWithoutChildNotes();
        for (const child of this._childNotes) newNote.addChildNote(child.clone());
        return newNote;
    }

    cloneWithoutChildNotes() {
        return this.cloneNote();
    }
}
