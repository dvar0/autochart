// Ported from YARG.Core Chart/ParsingProperties.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).
// ParseSettings is a C# struct: it is copied on assignment and when passed by value, so
// cloneParseSettings() exists and the loader works on a copy.

export const DrumsType = Object.freeze({
    Unknown: 0,
    FourLane: 1 << 0,
    ProDrums: 1 << 1,
    FiveLane: 1 << 2,
    FourOrPro: 3,
    FourOrFive: 5,
    ProOrFive: 6,
    Any: 7,
});

// DrumsTypeQuery.Has
export function drumsTypeHas(type, value) {
    return (type & value) === value;
}

export const SETTING_DEFAULT = -1;

export function createParseSettings(fields = {}) {
    return {
        drumsType: DrumsType.Unknown,
        hopoThreshold: SETTING_DEFAULT,
        chordHopoCancellation: false,
        sustainCutoffThreshold: SETTING_DEFAULT,
        noteSnapThreshold: 0,
        starPowerNote: SETTING_DEFAULT,
        tuningOffsetCents: 0,
        ...fields,
    };
}

export function cloneParseSettings(settings) {
    return { ...settings };
}

export const ParseSettings = Object.freeze({
    get Default() {
        return createParseSettings();
    },
    get Default_Chart() {
        return createParseSettings({ sustainCutoffThreshold: 0 });
    },
    get Default_Midi() {
        return createParseSettings({ starPowerNote: 116 });
    },
});
