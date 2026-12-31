// Entry point of the .chart loader (not in YARG.Core: it stands in for IniSubEntry.ScanChart + LoadChart,
// which work on files; see Song/Entries/Ini/SongEntry.IniBase.cs).
//
//   loadSongChart({ chartText | chartBytes, iniText = null })
//     -> { songChart, parseSettings, drumsType }
//
// 1. Scan: song.ini modifiers (iniText) + the chart's [Song] header and track heads give the resolution,
//    the hopo/sustain thresholds and the drums type (scanChart).
// 2. Load: SongChart.FromDotChart with those ParseSettings.
// chartBytes are decoded the way a .NET StreamReader does (BOM detection, UTF-8 by default, invalid bytes
// become U+FFFD). chartText is used as given (a leading BOM character is dropped), except that a Resolution
// in quotes is read too: YARG's scan rejects it. If the scan fails the loader throws, as YARG rejects the song.
// parseSettings is the settings object passed to the loader; drumsType is the type after the reader resolved it.

import { SongChart } from "./songChart.js";
import { MoonSongLoader } from "./loaders/moonSong/moonSongLoader.js";
import { isValid } from "../song/entries/songEntry.js";
import { createParseSettings } from "./parsingProperties.js";
import { scanChart, chartParseSettings } from "../song/entries/ini/songEntryIniBase.js";
import { readSongIniFile } from "../io/ini/songIniHandler.js";
import { IniModifierCollection } from "../io/ini/iniModifierCollection.js";

// StreamReader(stream).ReadToEnd() with detectEncodingFromByteOrderMarks
export function decodeChartBytes(bytes) {
    const n = bytes.length;
    if (n >= 4 && bytes[0] === 0xFF && bytes[1] === 0xFE && bytes[2] === 0 && bytes[3] === 0) {
        return decodeUtf32(bytes, 4, true);
    }
    if (n >= 4 && bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 0xFE && bytes[3] === 0xFF) {
        return decodeUtf32(bytes, 4, false);
    }
    if (n >= 2 && bytes[0] === 0xFF && bytes[1] === 0xFE) return decodeUtf16(bytes, 2, true);
    if (n >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF) return decodeUtf16(bytes, 2, false);
    // TextDecoder strips a UTF-8 BOM and replaces invalid sequences with U+FFFD
    return new TextDecoder("utf-8").decode(bytes);
}

function decodeUtf16(bytes, offset, little) {
    const units = [];
    for (let i = offset; i + 1 < bytes.length; i += 2) {
        units.push(little ? bytes[i] | (bytes[i + 1] << 8) : (bytes[i] << 8) | bytes[i + 1]);
    }
    let s = "";
    for (let i = 0; i < units.length; i += 8192) s += String.fromCharCode(...units.slice(i, i + 8192));
    return s;
}

function decodeUtf32(bytes, offset, little) {
    let s = "";
    for (let i = offset; i + 3 < bytes.length; i += 4) {
        const cp = little
            ? (bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16) | (bytes[i + 3] << 24)) >>> 0
            : ((bytes[i] << 24) | (bytes[i + 1] << 16) | (bytes[i + 2] << 8) | bytes[i + 3]) >>> 0;
        s += cp <= 0x10FFFF && !(cp >= 0xD800 && cp <= 0xDFFF) ? String.fromCodePoint(cp) : "�";
    }
    return s;
}

// A scan YARG rejects (malformed header, bad resolution, unhandled hopofreq, no playable notes) throws here too.
// A song.ini without a name is rejected only with strict: true (the scanner's NoName), since a chart handed
// over without its song.ini has none.
export function loadSongChart({ chartText = null, chartBytes = null, iniText = null, strict = false } = {}) {
    if (chartText === null && chartBytes === null) throw new Error("loadSongChart needs chartText or chartBytes");

    const encoder = new TextEncoder();
    chartText = chartText?.replace(/^([ \t]*Resolution[ \t]*=[ \t]*)"[ \t]*(\d+)[ \t]*"[ \t]*$/im, "$1$2") ?? null;
    const bytes = chartBytes ?? encoder.encode(chartText);
    let text = chartText ?? decodeChartBytes(chartBytes);
    if (chartText !== null && text.charCodeAt(0) === 0xFEFF) text = text.substring(1);

    let modifiers = new IniModifierCollection();
    if (iniText !== null) modifiers = readSongIniFile(typeof iniText === "string" ? encoder.encode(iniText) : iniText);

    const scan = scanChart(bytes, modifiers);
    if (scan === null) throw new Error("Song scan failed");
    if (!isValid(scan.parts)) throw new Error("Song scan failed: no notes");
    if (strict && !scan.hasName) throw new Error("Song scan failed: no name");
    const parseSettings = createParseSettings(chartParseSettings(scan.settings, scan.parts));

    const loader = MoonSongLoader.loadDotChart(parseSettings, text);
    const songChart = new SongChart(loader);
    return { songChart, parseSettings, drumsType: loader.settings.drumsType };
}
