// Ported from YARG.Core Extensions/StringExtensions.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).
// ReadOnlySpan<char> becomes a plain JS string (slices are copies, which is behaviourally the same).
// The Latin1 trimmers are not ported. dotNetTrim/dotNetTrimStart/dotNetTrimEnd stand for the
// parameterless .NET Trim()/TrimStart()/TrimEnd() (char.IsWhiteSpace), and trimStartChar for
// MemoryExtensions.TrimStart(span, char); the loader uses them in several places.

import { isAsciiWhitespace, isWhiteSpace } from "./characterExtensions.js";

function trimWith(str, pred) {
    let start = 0;
    let end = str.length;
    while (start < str.length && pred(str.charCodeAt(start))) start++;
    while (end > start && pred(str.charCodeAt(end - 1))) end--;
    return str.substring(start, end);
}

function trimStartWith(str, pred) {
    let start = 0;
    while (start < str.length && pred(str.charCodeAt(start))) start++;
    return str.substring(start);
}

function trimEndWith(str, pred) {
    let end = str.length;
    while (end > 0 && pred(str.charCodeAt(end - 1))) end--;
    return str.substring(0, end);
}

export const trimAscii = (str) => trimWith(str, isAsciiWhitespace);
export const trimStartAscii = (str) => trimStartWith(str, isAsciiWhitespace);
export const trimEndAscii = (str) => trimEndWith(str, isAsciiWhitespace);

export const dotNetTrim = (str) => trimWith(str, isWhiteSpace);
export const dotNetTrimStart = (str) => trimStartWith(str, isWhiteSpace);
export const dotNetTrimEnd = (str) => trimEndWith(str, isWhiteSpace);

// TrimStart(char) / TrimEnd(char) / Trim(char): remove all leading/trailing occurrences
export function trimStartChar(str, ch) {
    const code = ch.charCodeAt(0);
    return trimStartWith(str, (c) => c === code);
}
export function trimEndChar(str, ch) {
    const code = ch.charCodeAt(0);
    return trimEndWith(str, (c) => c === code);
}
export function trimChar(str, ch) {
    const code = ch.charCodeAt(0);
    return trimWith(str, (c) => c === code);
}

// TrimOnce: removes at most one trimChar at each end
export function trimOnce(buffer, trimCharStr) {
    if (buffer.length > 0 && buffer[0] === trimCharStr) buffer = buffer.substring(1);
    if (buffer.length > 0 && buffer[buffer.length - 1] === trimCharStr) buffer = buffer.substring(0, buffer.length - 1);
    return buffer;
}

export function trimStartOnce(buffer, trimCharStr) {
    if (buffer.length > 0 && buffer[0] === trimCharStr) buffer = buffer.substring(1);
    return buffer;
}

export function trimEndOnce(buffer, trimCharStr) {
    if (buffer.length > 0 && buffer[buffer.length - 1] === trimCharStr) buffer = buffer.substring(0, buffer.length - 1);
    return buffer;
}
