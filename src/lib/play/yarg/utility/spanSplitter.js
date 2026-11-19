// Ported from YARG.Core Utility/SpanSplitter.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).
// ReadOnlySpan<char> is a JS string. The splitter's trim processors are selected by name:
//   "none"   SpanSplitProcessor (no trimming)
//   "dotnet" TrimSplitProcessor (span.Trim(), char.IsWhiteSpace)
//   "ascii"  AsciiTrimSplitProcessor (chars <= 32)
// The Latin1 processor is not ported.
// SplitOnce returns the segment and leaves the remaining text in splitOnce.remaining (a C# `out`
// parameter), which avoids allocating a result object per call.
// The `T` generic is fixed to char, and the ref struct enumerator is a JS iterable.

import { trimAscii, dotNetTrim } from "../extensions/stringExtensions.js";

const TRIMMERS = {
    none: (s) => s,
    dotnet: dotNetTrim,
    ascii: trimAscii,
};

export function splitOnce(buffer, split, trimKind = "none") {
    const trim = TRIMMERS[trimKind];
    let remaining = buffer;
    let result = "";
    while (result.length === 0 && remaining.length !== 0) {
        let splitIndex = remaining.indexOf(split);
        if (splitIndex < 0) splitIndex = remaining.length;

        result = trim(remaining.substring(0, splitIndex));

        while (splitIndex < remaining.length && remaining[splitIndex] === split) splitIndex++;

        remaining = trim(remaining.substring(splitIndex));
    }
    splitOnce.remaining = remaining;
    return result;
}
splitOnce.remaining = "";

export const splitOnceTrimmed = (buffer, split) => splitOnce(buffer, split, "dotnet");
export const splitOnceTrimmedAscii = (buffer, split) => splitOnce(buffer, split, "ascii");

// SpanSplitter<char, TSplitter>: iterate with for...of, or call moveNext()/current by hand.
export class SpanSplitter {
    constructor(buffer, split, trimKind = "none") {
        this._original = buffer;
        this._remaining = buffer;
        this._split = split;
        this._trimKind = trimKind;
        this.current = "";
    }

    get original() { return this._original; }
    get remaining() { return this._remaining; }
    get split() { return this._split; }

    // CurrentToEnd
    get currentToEnd() {
        const fromEnd = this._remaining.length === 0 ? this.current.length
            : this.current.length + 1 + this._remaining.length;
        return this._original.substring(this._original.length - fromEnd);
    }

    getNext() {
        return this.moveNext() ? this.current : "";
    }

    moveNext() {
        if (this._remaining.length === 0) return false;
        this.current = splitOnce(this._remaining, this._split, this._trimKind);
        this._remaining = splitOnce.remaining;
        return this.current.length !== 0;
    }

    reset() {
        this.current = "";
        this._remaining = this._original;
    }

    // The C# GetEnumerator() returns a copy of the struct, so iteration starts from the current state.
    [Symbol.iterator]() {
        const copy = new SpanSplitter(this._original, this._split, this._trimKind);
        copy._remaining = this._remaining;
        copy.current = this.current;
        return {
            next() {
                return copy.moveNext() ? { value: copy.current, done: false } : { value: undefined, done: true };
            },
        };
    }
}

export const splitTrimmed = (buffer, split) => new SpanSplitter(buffer, split, "dotnet");
export const splitTrimmedAscii = (buffer, split) => new SpanSplitter(buffer, split, "ascii");
export const splitAsSpan = (buffer, split) => new SpanSplitter(buffer, split, "none");
