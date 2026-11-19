// Ported from YARG.Core Utility/MathUtil.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).

// Exactness helpers for the port (not part of the C# source): C# integer, float and rounding
// semantics that plain JS numbers do not have.

const _f64 = new Float64Array(1);
const _u64 = new BigUint64Array(_f64.buffer);

const POSITIVE_ZERO_BITS = 0x0000_0000_0000_0000n;
const NEGATIVE_ZERO_BITS = 0x8000_0000_0000_0000n;
const POSITIVE_INFINITY_BITS = 0x7ff0_0000_0000_0000n;
const NEGATIVE_INFINITY_BITS = 0xfff0_0000_0000_0000n;

export const DOUBLE_EPSILON = Number.MIN_VALUE; // double.Epsilon (smallest positive denormal)
export const DOUBLE_MAX_VALUE = Number.MAX_VALUE;
export const DOUBLE_MIN_VALUE = -Number.MAX_VALUE; // double.MinValue
export const INT_MAX_VALUE = 2147483647;
export const UINT_MAX_VALUE = 4294967295;

export function doubleToUInt64Bits(x) {
    _f64[0] = x;
    return _u64[0];
}

export function uInt64BitsToDouble(bits) {
    _u64[0] = bits;
    return _f64[0];
}

export const MathUtil = {
    // https://github.com/dotnet/runtime/blob/4bbd32d81f97096e9b51ed76ec0e202962e3a115/src/libraries/System.Private.CoreLib/src/System/Math.cs#L287
    bitIncrement(x) {
        let bits = doubleToUInt64Bits(x);

        if (!Number.isFinite(x)) {
            // NaN returns NaN
            // -Infinity returns MinValue
            // +Infinity returns +Infinity
            return bits === NEGATIVE_INFINITY_BITS ? DOUBLE_MIN_VALUE : x;
        }

        if (bits === NEGATIVE_ZERO_BITS) {
            // -0.0 returns Epsilon
            return DOUBLE_EPSILON;
        }

        // Negative values need to be decremented
        // Positive values need to be incremented
        if (isNegative(x)) {
            bits -= 1n;
        } else {
            bits += 1n;
        }

        return uInt64BitsToDouble(bits);
    },

    bitDecrement(x) {
        let bits = doubleToUInt64Bits(x);

        if (!Number.isFinite(x)) {
            // NaN returns NaN
            // -Infinity returns -Infinity
            // +Infinity returns MaxValue
            return bits === POSITIVE_INFINITY_BITS ? DOUBLE_MAX_VALUE : x;
        }

        if (bits === POSITIVE_ZERO_BITS) {
            // +0.0 returns -double.Epsilon
            return -DOUBLE_EPSILON;
        }

        // Negative values need to be incremented
        // Positive values need to be decremented
        if (isNegative(x)) {
            bits += 1n;
        } else {
            bits -= 1n;
        }

        return uInt64BitsToDouble(bits);
    },
};

// double.IsNegative: sign bit set (true for -0.0 and negative NaN)
function isNegative(x) {
    return (doubleToUInt64Bits(x) & NEGATIVE_ZERO_BITS) !== 0n;
}

// Math.Round(double): banker's rounding (midpoint to even).
export function roundToEven(x) {
    if (!Number.isFinite(x)) return x;
    const f = Math.floor(x);
    const diff = x - f;
    if (diff < 0.5) return f;
    if (diff > 0.5) return f + 1;
    return f % 2 === 0 ? f : f + 1;
}

// (uint) cast of an arithmetic result held in a JS number (wraps like unchecked uint arithmetic).
export function toUInt(x) {
    return x >>> 0;
}

// (uint)someDouble: truncation toward zero. Out-of-range values are unspecified in C#; we saturate
// like modern .NET does on x64.
export function doubleToUInt(x) {
    if (x !== x) return 0;
    const t = Math.trunc(x);
    if (t <= 0) return 0;
    if (t >= 4294967295) return 4294967295;
    return t;
}

// (int)someDouble: truncation toward zero, saturating (NaN -> 0).
export function doubleToInt(x) {
    if (x !== x) return 0;
    const t = Math.trunc(x);
    if (t <= -2147483648) return -2147483648;
    if (t >= 2147483647) return 2147483647;
    return t;
}

// Math.Clamp(value, min, max) for doubles/ints/uints (throws in C# when min > max; we do the same).
export function clamp(value, min, max) {
    if (min > max) throw new RangeError("clamp: min > max");
    if (value < min) return min;
    if (value > max) return max;
    return value;
}

export const fround = Math.fround;
