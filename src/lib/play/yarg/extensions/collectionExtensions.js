// Ported from YARG.Core Extensions/CollectionExtensions.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).
// Extension methods are free functions taking the list first. A SearchComparison is a function
// (item, target) => number. `out Range` results are {start, end} objects (null when the C# returns false).
// Shuffle/PickRandom/PeekOrDefault/DequeueOrDefault are not ported (unused by the loader).

// List<T>.Duplicate for T : ICloneable<T>
export function duplicate(list) {
    const newList = [];
    for (const ev of list) newList.push(ev.clone());
    return newList;
}

// Returns the index of the match, or the last mid index probed when there is none (-1 for an empty list).
export function binarySearch(list, target, comparer) {
    let min = 0;
    let max = list.length - 1;
    let index = -1;
    while (min <= max) {
        index = (min + max) >> 1;
        const c = comparer(list[index], target);
        if (c < 0) {
            min = index + 1;
        } else if (c > 0) {
            max = index - 1;
        } else {
            return index;
        }
    }
    return index;
}

function adjustToLowerBound(list, target, comparer, index, before) {
    while (index - 1 >= 0 && comparer(list[index - 1], target) >= 0) index--;
    if (before && comparer(list[index], target) > 0) {
        index--;
    } else if (!before && comparer(list[index], target) < 0) {
        index++;
    }
    return index;
}

function adjustToUpperBound(list, target, comparer, index) {
    const count = list.length;
    while (index < count && comparer(list[index], target) <= 0) index++;
    return index;
}

export function lowerBound(list, target, comparer, before) {
    let index = binarySearch(list, target, comparer);
    if (index >= 0) index = adjustToLowerBound(list, target, comparer, index, before);
    return index;
}

export function upperBound(list, target, comparer) {
    let index = binarySearch(list, target, comparer);
    if (index >= 0) index = adjustToUpperBound(list, target, comparer, index);
    return index;
}

// The `TItem? LowerBoundElement(...)` overload. The bool/out overload is not ported.
export function lowerBoundElement(list, target, comparer, before) {
    const index = lowerBound(list, target, comparer, before);
    return index >= 0 && index < list.length ? list[index] : null;
}

export function upperBoundElement(list, target, comparer) {
    const index = upperBound(list, target, comparer);
    return index >= 0 && index < list.length ? list[index] : null;
}

export function findEqualRange(list, target, comparer) {
    const index = binarySearch(list, target, comparer);
    if (index < 0 || comparer(list[index], target) !== 0) return null;
    const start = adjustToLowerBound(list, target, comparer, index, false);
    const end = adjustToUpperBound(list, target, comparer, index);
    return { start, end };
}

export function findRange(list, start, end, comparer, endInclusive) {
    const c = start < end ? -1 : start > end ? 1 : 0;
    if (c > 0) throw new Error("Range start cannot be greater than range end");
    const startIndex = lowerBound(list, start, comparer, false);
    const endIndex = endInclusive
        ? upperBound(list, end, comparer)
        : lowerBound(list, end, comparer, false);
    if (startIndex < 0 || endIndex < 0 || startIndex >= endIndex) return null;
    return { start: startIndex, end: endIndex };
}

export function orderedInsert(list, item, comparer) {
    let insertIndex = upperBound(list, item, comparer);
    if (insertIndex < 0) insertIndex = 0;
    list.splice(insertIndex, 0, item);
}

export function orderedInsertFromBack(list, item, comparer) {
    for (let i = list.length - 1; i >= 0; i--) {
        if (comparer(list[i], item) <= 0) {
            list.splice(i + 1, 0, item);
            break;
        }
    }
}

export function orderedInsertFromFront(list, item, comparer) {
    const count = list.length;
    for (let i = 0; i < count; i++) {
        if (comparer(list[i], item) > 0) {
            list.splice(i, 0, item);
            break;
        }
    }
}
