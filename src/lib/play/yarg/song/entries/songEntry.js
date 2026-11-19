// Ported from YARG.Core Song/Entries/SongEntry.Scanning.cs (the parts that do not read MIDI)
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).
// ParseMidi, the cache and the metadata members of SongEntry are not ported. `parts` is a plain object of
// PartValues keyed by lowerCamelCase part name (fiveFretGuitar, fourLaneDrums, ...). IsValid only looks at the
// parts a .chart scan can fill.

import { DifficultyMask } from "../../instrumentEnums.js";
import { DrumsType, drumsTypeHas } from "../../chart/parsingProperties.js";
import { PartValues } from "./availableParts/partValues.js";

export const LOADER_SETTINGS_DEFAULT = Object.freeze({
    hopoThreshold: -1,
    sustainCutoffThreshold: -1,
    overdiveMidiNote: 116,
    tuningOffsetCents: 0,
});

export const PART_NAMES = [
    "fiveFretGuitar", "fiveFretBass", "fiveFretRhythm", "fiveFretCoopGuitar", "keys",
    "sixFretGuitar", "sixFretBass", "sixFretRhythm", "sixFretCoopGuitar",
    "fourLaneDrums", "proDrums", "fiveLaneDrums",
];

export function createAvailableParts() {
    const parts = {};
    for (const name of PART_NAMES) parts[name] = new PartValues();
    return parts;
}

export function finalizeDrums(parts, drumsType) {
    if (!drumsTypeHas(drumsType, DrumsType.FourLane)) {
        if (drumsTypeHas(drumsType, DrumsType.ProDrums)) {
            parts.proDrums.difficulties = parts.fourLaneDrums.difficulties;
        } else {
            parts.fiveLaneDrums.difficulties = parts.fourLaneDrums.difficulties;
            parts.fourLaneDrums.difficulties = DifficultyMask.None;
        }
    }
}

export function isValid(parts) {
    return PART_NAMES.some((n) => parts[n].isActive());
}

export function parseDrumsType(parts) {
    if (parts.fourLaneDrums.isActive()) return DrumsType.FourLane;
    if (parts.fiveLaneDrums.isActive()) return DrumsType.FiveLane;
    return DrumsType.Unknown;
}
