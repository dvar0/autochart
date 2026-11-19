// Numeric helpers for the chart loader port (C# casts and rounding).
// Private to the loader: the engine has its own copies in utility/mathUtil.js.

// Math.Round(double): banker's rounding (half to even).
export function roundToEven(x) {
    if (!Number.isFinite(x)) return x;
    const f = Math.floor(x);
    const diff = x - f;
    if (diff < 0.5) return f;
    if (diff > 0.5) return f + 1;
    return f % 2 === 0 ? f : f + 1;
}

// (uint) cast of a double: truncates, saturates, NaN is 0 (.NET Core 3.0+ x64 behaviour).
export function doubleToUInt(x) {
    if (x !== x) return 0;
    if (x <= 0) return 0;
    if (x >= 4294967295) return 4294967295;
    return Math.trunc(x);
}

// (int) cast of a double: truncates, saturates, NaN is 0.
export function doubleToInt(x) {
    if (x !== x) return 0;
    if (x <= -2147483648) return -2147483648;
    if (x >= 2147483647) return 2147483647;
    return Math.trunc(x);
}

// (long) cast of a double, kept as a JS number (exact up to 2^53, which is all the loader needs).
export function doubleToLong(x) {
    if (x !== x) return 0;
    return Math.trunc(x);
}

export const UINT_MAX_VALUE = 4294967295;
export const INT_MAX_VALUE = 2147483647;
export const INT_MIN_VALUE = -2147483648;
export const LONG_MAX_VALUE = 9223372036854775807; // approximate (2^63); only used as a clamp bound
export const LONG_MIN_VALUE = -9223372036854775808;
export const DOUBLE_MAX_VALUE = Number.MAX_VALUE;

// YargMath.Lerp(uint, uint, double)
export function lerpUInt(start, end, percent) {
    return doubleToUInt(start + ((end - start) >>> 0) * percent);
}

// YargMath.InverseLerpD(uint, uint, uint)
export function inverseLerpDUInt(start, end, value) {
    if (start === end) return value < start ? 0 : 1;
    return ((value - start) >>> 0) / ((end - start) >>> 0);
}
