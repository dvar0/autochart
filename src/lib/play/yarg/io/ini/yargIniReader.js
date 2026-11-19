// Ported from YARG.Core IO/Ini/YARGIniReader.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).
// ReadIniFile(path) is not ported (no file system); ReadIniFile(bytes, lookups) is readIniFile. Errors are
// swallowed like the C# does (it logs and returns an empty result). lookups is a plain object keyed by
// the lowercased section name; the result is a Map<string, IniModifierCollection>.

import * as R from "../textReader/yargTextReader.js";
import { IniModifierCollection } from "./iniModifierCollection.js";

export function readIniFile(bytes, lookups) {
    try {
        const byteContainer = R.tryUTF8(bytes);
        if (byteContainer !== null) return processIni(byteContainer, lookups);

        const chars = R.tryUTF16Cast(bytes);
        if (chars !== null) return processIni(R.createUTF16Container(chars), lookups);

        const ints = R.castUTF32(bytes);
        return processIni(R.createUTF32Container(ints), lookups);
    } catch {
        return new Map();
    }
}

function processIni(container, lookups) {
    const collections = new Map();
    while (true) {
        const section = trySection(container);
        if (section === null) break;

        const nodes = Object.prototype.hasOwnProperty.call(lookups, section) ? lookups[section] : null;
        if (nodes !== null) {
            collections.set(section, extractModifiers(container, nodes));
        } else {
            R.skipLinesUntil(container, R.OPEN_BRACKET);
        }
    }
    return collections;
}

// returns the lowercased section line or null
function trySection(container) {
    if (container.isAtEnd() || (container.get() !== 91 && !R.skipLinesUntil(container, R.OPEN_BRACKET))) {
        return null;
    }
    return R.peekLine(container).toLowerCase();
}

function extractModifiers(container, outlines) {
    const collection = new IniModifierCollection();
    while (isStillCurrentSection(container)) {
        const name = R.extractModifierName(container).toLowerCase();
        if (Object.prototype.hasOwnProperty.call(outlines, name)) {
            collection.add(container, outlines[name], false);
        }
    }
    return collection;
}

function isStillCurrentSection(container) {
    R.gotoNextLine(container);
    return !container.isAtEnd() && container.get() !== 91;
}
