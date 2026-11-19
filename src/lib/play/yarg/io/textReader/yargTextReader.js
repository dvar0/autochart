// Ported from YARG.Core IO/TextReader/YARGTextReader.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).
// Numbers: TryExtract takes the C# type name ("uint", "int", "long", "ulong", "ushort", "short",
// "double", "float") and returns the value or null (C# returns false); `out` values are never needed
// on failure because every caller defaults them to 0.
// long/ulong are JS numbers (exact up to 2^53; beyond that they saturate like the C# soft maximum).
// Dropped: the Sng helpers (none here). Decode() uses TextDecoder for utf8 with the same
// strict-UTF8-then-Latin1 fallback.

import { YARGTextContainer } from "./yargTextContainer.js";

export const WHITESPACE_LIMIT = 32;

const NEWLINE = 10;
const OPEN_BRACKET = 91;
export const CLOSE_BRACE = 125;
export { OPEN_BRACKET, NEWLINE };

const CH_0 = 48;
const CH_9 = 57;

const strictDecoder = new TextDecoder("utf-8", { fatal: true });

// YARGTextReader.TryUTF8: returns a container, or null when the data is a UTF-16 BOM (FE FF / FF FE).
export function tryUTF8(data) {
    const at = (i) => {
        if (i >= data.length) throw new Error("InvalidOperationException");
        return data[i];
    };
    if ((at(1) === 0xFE && data[0] === 0xFF) || (data[0] === 0xFE && data[1] === 0xFF)) return null;
    const container = new YARGTextContainer(data, "utf8");
    if (at(2) === 0xBF && data[0] === 0xEF && data[1] === 0xBB) container.position += 3;
    skipPureWhitespace(container);
    return container;
}

// YARGTextReader.TryUTF16Cast: Uint16Array or null (when the third byte is 0, the data is UTF-32)
export function tryUTF16Cast(data) {
    if (2 >= data.length) throw new Error("InvalidOperationException");
    if (data[2] === 0) return null;
    const OFFSET = 2;
    const length = Math.trunc((data.length - OFFSET) / 2);
    const buffer = new Uint16Array(length);
    const little = data[0] === 0xFF; // the C# swaps when (data[0] == 0xFF) != IsLittleEndian; hosts are little-endian
    for (let i = 0, j = OFFSET; i < length; ++i, j += 2) {
        buffer[i] = little ? (data[j] | (data[j + 1] << 8)) : ((data[j] << 8) | data[j + 1]);
    }
    return buffer;
}

export function createUTF16Container(data) {
    const container = new YARGTextContainer(data, "utf16");
    skipPureWhitespace(container);
    return container;
}

// YARGTextReader.CastUTF32 (offset 3 and the odd byte mix of the swapped branch are as in C#)
export function castUTF32(data) {
    const OFFSET = 3;
    const length = Math.trunc((data.length - OFFSET) / 4);
    const buffer = new Int32Array(Math.max(length, 0));
    const little = data[0] === 0xFF;
    for (let i = 0, j = OFFSET; i < buffer.length; ++i, j += 4) {
        buffer[i] = little
            ? (data[j] | (data[j + 1] << 8) | (data[j + 2] << 16) | (data[j + 3] << 24))
            : ((data[j] << 24) | (data[j + 1] << 16) | (data[j + 2] << 16) | data[j + 3]);
    }
    return buffer;
}

export function createUTF32Container(data) {
    const container = new YARGTextContainer(data, "utf32");
    skipPureWhitespace(container);
    return container;
}

export function skipPureWhitespace(container) {
    while (!container.isAtEnd() && container.get() <= WHITESPACE_LIMIT) ++container.position;
}

export function skipWhitespace(container) {
    while (!container.isAtEnd()) {
        const ch = container.get();
        if (ch > WHITESPACE_LIMIT || ch === NEWLINE) return ch;
        ++container.position;
    }
    return 0;
}

export function skipWhitespaceAndEquals(container) {
    while (!container.isAtEnd()) {
        const ch = container.get();
        if (ch <= WHITESPACE_LIMIT) {
            if (ch === NEWLINE) break;
        } else if (ch !== 61 /* '=' */) {
            break;
        }
        ++container.position;
    }
}

export function gotoNextLine(container) {
    const index = container.indexOfInRemainder(NEWLINE);
    if (index >= 0) {
        container.position += index;
        skipPureWhitespace(container);
    } else {
        container.position = container.length;
    }
}

export function skipLinesUntil(container, stopCharacter) {
    gotoNextLine(container);
    while (true) {
        const i = container.indexOfInRemainder(stopCharacter);
        if (i === -1) {
            container.position = container.length;
            return false;
        }
        container.position += i;

        const limit = -i;
        for (let test = -1; test >= limit; --test) {
            const val = container.at(test);
            if (val === NEWLINE) return true;
            if (val > WHITESPACE_LIMIT) break;
        }
        ++container.position;
    }
}

export function extractModifierName(container) {
    let length = 0;
    while (container.position + length < container.length) {
        const val = container.at(length);
        if (val <= WHITESPACE_LIMIT || val === 61) break;
        ++length;
    }
    const name = decode(container, container.position, length);
    container.position += length;
    skipWhitespaceAndEquals(container);
    return name;
}

export function peekLine(container) {
    let length = container.indexOfInRemainder(NEWLINE);
    if (length === -1) length = container.length - container.position;
    while (length > 0 && container.at(length - 1) <= WHITESPACE_LIMIT) --length;
    return trimEnd(decode(container, container.position, length));
}

// string.TrimEnd() (.NET whitespace)
function trimEnd(s) {
    let end = s.length;
    while (end > 0 && isDotNetWhiteSpace(s.charCodeAt(end - 1))) end--;
    return s.substring(0, end);
}

function isDotNetWhiteSpace(c) {
    return (c >= 9 && c <= 13) || c === 32 || c === 0x85 || c === 0xA0 || c === 0x1680 ||
        (c >= 0x2000 && c <= 0x200A) || c === 0x2028 || c === 0x2029 || c === 0x202F || c === 0x205F || c === 0x3000;
}

export function extractText(container, isChartFile) {
    let stringBegin = container.position;
    let stringEnd = -1;

    if (isChartFile && !container.isAtEnd() && container.get() === 34 /* '"' */) {
        while (true) {
            ++container.position;
            if (container.isAtEnd()) break;

            const ch = container.get();
            if (ch === NEWLINE) break;

            if (stringEnd === -1) {
                if (ch === 34 && container.at(-1) !== 92 /* '\\' */) {
                    ++stringBegin;
                    stringEnd = container.position;
                } else if (ch === 13) {
                    stringEnd = container.position;
                }
            }
        }
    } else {
        while (!container.isAtEnd()) {
            const ch = container.get();
            if (ch === NEWLINE) break;
            if (ch === 13 && stringEnd === -1) stringEnd = container.position;
            ++container.position;
        }
    }

    if (stringEnd === -1) stringEnd = container.position;

    const buf = container.getBuffer();
    while (stringEnd > stringBegin && buf[stringEnd - 1] <= WHITESPACE_LIMIT) --stringEnd;

    return decode(container, stringBegin, stringEnd - stringBegin);
}

export function extractBoolean(container) {
    if (container.isAtEnd()) return false;
    if (container.get() === 49 /* '1' */) return true;
    return container.position + 4 <= container.length &&
        (container.at(0) | 0x20) === 116 &&
        (container.at(1) | 0x20) === 114 &&
        (container.at(2) | 0x20) === 117 &&
        (container.at(3) | 0x20) === 101;
}

const INT_TYPES = {
    ulong: { signed: false, softMax: 18446744073709551615 / 10, last: 5, max: 18446744073709551615, min: 0 },
    uint: { signed: false, softMax: Math.trunc(4294967295 / 10), last: 5, max: 4294967295, min: 0 },
    ushort: { signed: false, softMax: Math.trunc(65535 / 10), last: 5, max: 65535, min: 0 },
    long: { signed: true, softMax: 9223372036854775807 / 10, last: 7, max: 9223372036854775807, min: -9223372036854775808 },
    int: { signed: true, softMax: Math.trunc(2147483647 / 10), last: 7, max: 2147483647, min: -2147483648 },
    short: { signed: true, softMax: Math.trunc(32767 / 10), last: 7, max: 32767, min: -32768 },
};

// TryExtract<TNumber> for the integer types; null when the C# returns false
export function tryExtractInteger(text, type) {
    const info = INT_TYPES[type];
    if (text.isAtEnd()) return null;

    let ch = text.get();
    let sign = 1;
    if (ch === 45 /* '-' */ || ch === 43 /* '+' */) {
        if (ch === 45) {
            if (!info.signed) return null;
            sign = -1;
        }
        ++text.position;
        if (text.isAtEnd()) return null;
        ch = text.get();
    }

    if (ch < CH_0 || CH_9 < ch) return null;

    let tmp = 0;
    while (true) {
        tmp += ch - CH_0;
        ++text.position;
        if (text.isAtEnd()) break;

        ch = text.get();
        if (ch < CH_0 || CH_9 < ch) break;

        if (tmp < info.softMax || (tmp === info.softMax && ch <= 48 + info.last)) {
            tmp *= 10;
            continue;
        }

        // Overflow: swallow the remaining digits and saturate
        while (!text.isAtEnd()) {
            ch = text.get();
            if (ch < CH_0 || CH_9 < ch) break;
            ++text.position;
        }
        return info.signed ? (sign === 1 ? info.max : info.min) : info.max;
    }
    return info.signed ? tmp * sign : tmp;
}

// TryExtract(out double)
export function tryExtractDouble(text) {
    let value = 0;
    if (text.isAtEnd()) return null;

    let ch = text.get();
    const sign = ch === 45 ? -1 : 1;
    if (ch === 45 || ch === 43) {
        ++text.position;
        if (text.isAtEnd()) return null;
        ch = text.get();
    }

    if (ch < CH_0 || (CH_9 < ch && ch !== 46 /* '.' */)) return null;

    while (CH_0 <= ch && ch <= CH_9) {
        value *= 10;
        value += ch - CH_0;
        ++text.position;
        if (text.isAtEnd()) break;
        ch = text.get();
    }

    if (ch === 46) {
        ++text.position;
        if (!text.isAtEnd()) {
            let divisor = 1;
            ch = text.get();
            while (CH_0 <= ch && ch <= CH_9) {
                divisor *= 10;
                value += (ch - CH_0) / divisor;
                ++text.position;
                if (text.isAtEnd()) break;
                ch = text.get();
            }
        }
    }
    value *= sign;
    return value;
}

// TryExtract(out float): the C# extracts a double and casts it, also when it failed (value 0)
export function tryExtractFloat(text) {
    const v = tryExtractDouble(text);
    return v === null ? null : Math.fround(v);
}

export function tryExtract(text, type) {
    switch (type) {
        case "double": return tryExtractDouble(text);
        case "float": return tryExtractFloat(text);
        default: return tryExtractInteger(text, type);
    }
}

export function tryExtractWithWhitespace(text, type) {
    const v = tryExtract(text, type);
    if (v === null) return null;
    skipWhitespace(text);
    return v;
}

// Decode(data, count, container)
function decode(container, start, count) {
    const data = container.getBuffer();
    switch (container.encoding) {
        case "utf8": {
            const bytes = data.subarray(start, start + count);
            try {
                return strictDecoder.decode(bytes);
            } catch {
                container.encoding = "latin1";
                return latin1(bytes);
            }
        }
        case "latin1":
            return latin1(data.subarray(start, start + count));
        case "utf16":
            return String.fromCharCode(...data.subarray(start, start + count));
        default: {
            let s = "";
            for (let i = start; i < start + count; i++) {
                const cp = data[i];
                s += cp >= 0 && cp <= 0x10FFFF ? String.fromCodePoint(cp) : "�";
            }
            return s;
        }
    }
}

function latin1(bytes) {
    let s = "";
    for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return s;
}
