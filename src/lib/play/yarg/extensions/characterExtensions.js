// Ported from YARG.Core Extensions/CharacterExtensions.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).
// Characters are JS UTF-16 code units given as numbers (charCode) or one-character strings; the
// ASCII helpers here take char CODES. The Latin1 table helpers are not ported (the chart loader
// only uses the ASCII ones).

export const ASCII_LOWERCASE_FLAG = 0x20;
export const ASCII_MAX_VALUE = 0x7F;

export const isBetween = (c, minInclusive, maxInclusive) =>
    ((c - minInclusive) >>> 0) <= ((maxInclusive - minInclusive) >>> 0);

export const isAscii = (c) => c <= ASCII_MAX_VALUE;
export const isAsciiLetter = (c) => isBetween((c | ASCII_LOWERCASE_FLAG) & 0xFFFF, 97, 122);
export const isAsciiLetterUpper = (c) => isBetween(c, 65, 90);
export const isAsciiLetterLower = (c) => isBetween(c, 97, 122);
export const isAsciiDigit = (c) => isBetween(c, 48, 57);
export const isAsciiWhitespace = (c) => c <= 32;
export const toAsciiUpper = (c) => (c & ~ASCII_LOWERCASE_FLAG) & 0xFFFF;
export const toAsciiLower = (c) => (c | ASCII_LOWERCASE_FLAG) & 0xFFFF;

// TryAsciiToNumber: returns the digit value, or -1 when the character is not '0'..'9'
// (the C# returns false and leaves a meaningless value).
export function tryAsciiToNumber(c) {
    const converted = (c - 48) >>> 0;
    return converted <= 9 ? converted : -1;
}

// char.IsWhiteSpace (used by string.Trim()/TrimStart()/TrimEnd() without arguments)
export function isWhiteSpace(c) {
    return (c >= 9 && c <= 13) || c === 32 || c === 0x85 || c === 0xA0 || c === 0x1680 ||
        (c >= 0x2000 && c <= 0x200A) || c === 0x2028 || c === 0x2029 || c === 0x202F ||
        c === 0x205F || c === 0x3000;
}
