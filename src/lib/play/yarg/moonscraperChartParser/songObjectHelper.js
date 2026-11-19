// Ported from YARG.Core's Moonscraper chart parser SongObjectHelper.cs (class MoonObjectHelper)
// (BSD-3-Clause, Alexander Ong).
// Overload: FindClosestPosition(uint position, list) -> findClosestPositionFromTick.
// Ported: the functions the .chart loader uses (FindClosestPosition, FindObjectsAtPosition, PushNote,
// AddToEnd, Insert). Editor-only helpers (ordered inserts, ranges, previous/next lookups, Remove) are
// left out. FindObjectsAtPosition returns {startIndex, length}.

import { MoonObject } from "./events/moonObject.js";

export const NOTFOUND = -1;

export function findClosestPosition(searchItem, objects) {
    let lowerBound = 0;
    let upperBound = objects.length - 1;
    let index = NOTFOUND;
    while (lowerBound <= upperBound) {
        const midPoint = (lowerBound + upperBound) >> 1;
        index = midPoint;
        if (objects[midPoint].insertionEquals(searchItem)) {
            break;
        } else if (objects[midPoint].insertionCompareTo(searchItem) < 0) {
            lowerBound = midPoint + 1;
        } else {
            upperBound = midPoint - 1;
        }
    }
    return index;
}

export function findClosestPositionFromTick(position, objects) {
    let lowerBound = 0;
    let upperBound = objects.length - 1;
    let index = NOTFOUND;
    while (lowerBound <= upperBound) {
        const midPoint = (lowerBound + upperBound) >> 1;
        index = midPoint;
        if (objects[midPoint].tick === position) {
            break;
        } else if (objects[midPoint].tick < position) {
            lowerBound = midPoint + 1;
        } else {
            upperBound = midPoint - 1;
        }
    }
    return index;
}

export function findObjectsAtPosition(position, objects) {
    const index = findClosestPositionFromTick(position, objects);
    let startIndex = 0;
    let length = 0;
    if (index !== NOTFOUND && objects[index].tick === position) {
        let lowRange = index;
        let highRange = index;
        while (lowRange > 0 && objects[index].tick === objects[lowRange - 1].tick) --lowRange;
        while (highRange < objects.length - 1 && objects[index].tick === objects[highRange + 1].tick) ++highRange;
        length = highRange - lowRange + 1;
        startIndex = lowRange;
    }
    return { startIndex, length };
}

export function pushNote(note, notes) {
    const pos = notes.length;
    if (pos > 0) {
        note.previous = notes[pos - 1];
        notes[pos - 1].next = note;
    }
    notes.push(note);
    return pos;
}

export function addToEnd(item, list) {
    if (list.length < 1) {
        list.push(item);
        return;
    }

    if (item.tick < list[list.length - 1].tick) {
        throw new Error(`Can't add out-of-order event! Last tick: ${list[list.length - 1].tick}, event being added: ${item.tick}`);
    }

    for (let i = list.length - 1; i >= 0; i--) {
        if (list[i].tick < item.tick) break;

        // The C# compares against the last element on every iteration (not list[i]); same here.
        if (item.insertionEquals(list[list.length - 1])) {
            list[list.length - 1] = item;
            return;
        }
    }

    list.push(item);
}

function findPreviousOfType(isType, startPosition, list) {
    if (startPosition < 0 || startPosition > list.length - 1) return null;
    --startPosition;
    while (startPosition >= 0) {
        if (isType(list[startPosition])) return list[startPosition];
        --startPosition;
    }
    return null;
}

function findNextOfType(isType, startPosition, list) {
    if (startPosition < 0 || startPosition > list.length - 1) return null;
    ++startPosition;
    while (startPosition < list.length) {
        if (isType(list[startPosition])) return list[startPosition];
        ++startPosition;
    }
    return null;
}

export function insert(item, list) {
    let insertionPos = NOTFOUND;
    const count = list.length;

    if (count > 0) {
        if (list[count - 1].insertionCompareTo(item) < 0) {
            insertionPos = count;
            list.push(item);
        } else if (list[count - 1].tick === item.tick && item.classID === list[count - 1].classID) {
            let pos = count - 1;
            while (pos >= 0 && list[pos].insertionCompareTo(item) >= 0) --pos;

            insertionPos = pos + 1;
            if (insertionPos < count && list[insertionPos].insertionEquals(item)) {
                list[insertionPos] = item;
            } else {
                list.splice(insertionPos, 0, item);
            }
        } else {
            insertionPos = findClosestPosition(item, list);
            if (insertionPos !== NOTFOUND) {
                if (list[insertionPos].insertionEquals(item) && item.classID === list[insertionPos].classID) {
                    list[insertionPos] = item;
                } else {
                    if (item.insertionCompareTo(list[insertionPos]) > 0) ++insertionPos;
                    list.splice(insertionPos, 0, item);
                }
            }
        }
    }

    if (insertionPos === NOTFOUND) {
        list.push(item);
        insertionPos = list.length - 1;
    }

    if (item.classID === MoonObject.ID.Note) {
        const current = list[insertionPos];
        const isNote = (o) => o.classID === MoonObject.ID.Note;
        const previous = findPreviousOfType(isNote, insertionPos, list);
        const next = findNextOfType(isNote, insertionPos, list);
        current.previous = previous;
        if (previous != null) previous.next = current;
        current.next = next;
        if (next != null) next.previous = current;
    }

    return insertionPos;
}
