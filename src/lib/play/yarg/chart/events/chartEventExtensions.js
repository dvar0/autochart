// Ported from YARG.Core Chart/Events/ChartEventExtensions.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).
// Overloads: the uint (tick) overload keeps the plain name; the double (time) overload gets the
// FromTime suffix (lowerBoundFromTime, upperBoundElementFromTime, findRangeFromTime ...).
// The bool + `out` variants of LowerBoundElement/UpperBoundElement are not ported (use the nullable ones).
// Range results are {start, end} or null.

import { NoteFlags } from "../notes/note.js";
import * as C from "../../extensions/collectionExtensions.js";

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const compareTime = (ev, time) => cmp(ev.time, time);
const compareTick = (ev, tick) => cmp(ev.tick, tick);
const compareEvent = (l, r) => cmp(l.tick, r.tick);

// List<TNote>.DuplicateNotes
export function duplicateNotes(notes) {
    const count = notes.length;
    const newNotes = [];
    if (count < 1) return newNotes;

    let previousNote = notes[0].clone();
    newNotes.push(previousNote);
    for (let i = 1; i < notes.length; i++) {
        const newNote = notes[i].clone();
        newNote.previousNote = previousNote;
        for (const child of newNote.childNotes) child.previousNote = previousNote;
        previousNote.nextNote = newNote;
        for (const child of previousNote.childNotes) child.nextNote = newNote;
        newNotes.push(newNote);
        previousNote = newNote;
    }
    return newNotes;
}

// List<GuitarNote>.RemoveNoteAt
export function removeNoteAt(notes, index) {
    const note = notes[index];
    if (index < 0 || index >= notes.length) return;

    if (note.childNotes.length === 0) {
        if (note.isSoloStart && !note.isSoloEnd) {
            if (note.nextNote != null) {
                note.nextNote.flags |= NoteFlags.SoloStart;
                for (const c of note.nextNote.childNotes) c.flags |= NoteFlags.SoloStart;
            }
        } else if (!note.isSoloStart && note.isSoloEnd) {
            if (note.previousNote != null) {
                note.previousNote.flags |= NoteFlags.SoloEnd;
                for (const c of note.previousNote.childNotes) c.flags |= NoteFlags.SoloEnd;
            }
        }

        if (note.isStarPowerStart && !note.isStarPowerEnd) {
            if (note.nextNote != null) {
                note.nextNote.flags |= NoteFlags.StarPowerStart;
                for (const c of note.nextNote.childNotes) c.flags |= NoteFlags.StarPowerStart;
            }
        }
        if (!note.isStarPowerStart && note.isStarPowerEnd) {
            if (note.previousNote != null) {
                note.previousNote.flags |= NoteFlags.StarPowerEnd;
                for (const c of note.previousNote.childNotes) c.flags |= NoteFlags.StarPowerEnd;
            }
        }

        notes.splice(index, 1);
        if (note.previousNote != null) note.previousNote.nextNote = note.nextNote;
        if (note.nextNote != null) note.nextNote.previousNote = note.previousNote;
    } else {
        const newParent = note.childNotes[0].clone();
        for (let i = 1; i < note.childNotes.length; i++) newParent.addChildNote(note.childNotes[i]);

        newParent.previousNote = note.previousNote;
        newParent.nextNote = note.nextNote;
        if (newParent.previousNote != null) newParent.previousNote.nextNote = newParent;
        if (newParent.nextNote != null) newParent.nextNote.previousNote = newParent;
        notes[index] = newParent;
    }
}

export function getStartTime(events) {
    if (events.length < 1) return Number.MAX_VALUE;
    return events[0].time;
}

export function getEndTime(events) {
    if (events.length < 1) return 0;
    return events[events.length - 1].timeEnd;
}

export function getNoteEndTime(notes) {
    if (notes.length < 1) return 0;
    let timeEnd = 0;
    for (const chord of notes) {
        timeEnd = Math.max(timeEnd, chord.timeEnd);
        for (const child of chord.childNotes) timeEnd = Math.max(timeEnd, child.timeEnd);
    }
    return timeEnd;
}

export function getFirstTick(events) {
    if (events.length < 1) return 0;
    return events[0].tick;
}

export function getLastTick(events) {
    if (events.length < 1) return 0;
    return events[events.length - 1].tickEnd;
}

export const lowerBound = (events, tick) => C.lowerBound(events, tick, compareTick, true);
export const lowerBoundFromTime = (events, time) => C.lowerBound(events, time, compareTime, true);
export const lowerBoundElement = (events, tick) => C.lowerBoundElement(events, tick, compareTick, true);
export const lowerBoundElementFromTime = (events, time) => C.lowerBoundElement(events, time, compareTime, true);
export const upperBound = (events, tick) => C.upperBound(events, tick, compareTick);
export const upperBoundFromTime = (events, time) => C.upperBound(events, time, compareTime);
export const upperBoundElement = (events, tick) => C.upperBoundElement(events, tick, compareTick);
export const upperBoundElementFromTime = (events, time) => C.upperBoundElement(events, time, compareTime);
export const findEqualRange = (events, tick) => C.findEqualRange(events, tick, compareTick);
export const findEqualRangeFromTime = (events, time) => C.findEqualRange(events, time, compareTime);
export const findRange = (events, startTick, endTick, endInclusive) =>
    C.findRange(events, startTick, endTick, compareTick, endInclusive);
export const findRangeFromTime = (events, startTime, endTime, endInclusive) =>
    C.findRange(events, startTime, endTime, compareTime, endInclusive);
export const orderedInsert = (events, item) => C.orderedInsert(events, item, compareEvent);
export const orderedInsertFromBack = (events, item) => C.orderedInsertFromBack(events, item, compareEvent);
export const orderedInsertFromFront = (events, item) => C.orderedInsertFromFront(events, item, compareEvent);
