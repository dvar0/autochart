// Ported from YARG.Core YargMath.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).
// Only the members the engine uses (InverseLerp family) are ported.

const fround = Math.fround;

export const YargMath = {
    // InverseLerpF(int, int, int)
    inverseLerpF(start, end, value) {
        if (start === end) return value < start ? 0 : 1;
        return fround(fround((value - start) | 0) / fround((end - start) | 0));
    },

    // InverseLerpF(uint, uint, uint)
    inverseLerpFUInt(start, end, value) {
        if (start === end) return value < start ? 0 : 1;
        return fround(fround((value - start) >>> 0) / fround((end - start) >>> 0));
    },

    // InverseLerpF(float, float, float): inputs must already be floats
    inverseLerpFFloat(start, end, value) {
        if (start === end) return value < start ? 0 : 1;
        return fround(fround(value - start) / fround(end - start));
    },

    // InverseLerpF(double, double, double)
    inverseLerpFDouble(start, end, value) {
        if (start === end) return value < start ? 0 : 1;
        return fround(fround(value - start) / fround(end - start));
    },

    // InverseLerpD(double, double, double)
    inverseLerpD(start, end, value) {
        if (start === end) return value < start ? 0 : 1;
        return (value - start) / (end - start);
    },
};
