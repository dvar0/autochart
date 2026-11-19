// Ported from YARG.Core IO/Ini/SongIniHandler.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).
// Only the modifiers that can change how a chart is scanned or parsed are in the table (drums type,
// hopo and sustain settings, tuning, overdrive note); everything else in the C# table is metadata, which
// this port never reads. Keys not listed are skipped by the ini reader exactly like unknown keys.
// ReadSongIniFile takes the ini text as bytes instead of a path.

import { IniModifierCollection, ModifierType, outline } from "./iniModifierCollection.js";
import { readIniFile } from "./yargIniReader.js";

export const SONG_INI_OUTLINES = {
    eighthnote_hopo: outline("eighthnote_hopo", ModifierType.Bool),
    five_lane_drums: outline("five_lane_drums", ModifierType.Bool),
    hopo_frequency: outline("hopo_frequency", ModifierType.Int64),
    hopofreq: outline("hopofreq", ModifierType.Int32),
    multiplier_note: outline("multiplier_note", ModifierType.Int32),
    name: outline("name", ModifierType.String),
    pro_drum: outline("pro_drums", ModifierType.Bool),
    pro_drums: outline("pro_drums", ModifierType.Bool),
    star_power_note: outline("multiplier_note", ModifierType.Int32),
    sustain_cutoff_threshold: outline("sustain_cutoff_threshold", ModifierType.Int64),
    tuning_offset_cents: outline("tuning_offset_cents", ModifierType.Int16),
};

const SONG_INI_LOOKUP_MAP = { "[song]": SONG_INI_OUTLINES };

// ReadSongIniFile(path) with the file already read: bytes is a Uint8Array
export function readSongIniFile(bytes) {
    const modifiers = readIniFile(bytes, SONG_INI_LOOKUP_MAP);
    return modifiers.get("[song]") ?? new IniModifierCollection();
}
