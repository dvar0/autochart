// Ported from YARG.Core IO/Ini/IniModifierCollection.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).
// The eleven typed dictionaries are kept (a key can live in several types, and Extract only looks in
// the requested one). Extract(key, type) returns the value and removes it, or null. Not ported:
// AddSng (.sng files), the DEBUG-only type mismatch check, and RichTextUtils.ReplaceColorNames on
// strings (irrelevant to chart parsing; strings are stored as read).

import * as R from "../textReader/yargTextReader.js";

export const ModifierType = Object.freeze({
    None: 0,
    String: 1,
    UInt64: 2,
    Int64: 3,
    UInt32: 4,
    Int32: 5,
    UInt16: 6,
    Int16: 7,
    Bool: 8,
    Float: 9,
    Double: 10,
    Int64Array: 11,
});

// IniModifierOutline: { output, type }
export const outline = (output, type) => ({ output, type });

const TYPE_NAMES = [
    "none", "string", "uint64", "int64", "uint32", "int32", "uint16", "int16", "bool", "float", "double", "int64Array",
];

const EXTRACT_TYPE = {
    [ModifierType.UInt64]: "ulong",
    [ModifierType.Int64]: "long",
    [ModifierType.UInt32]: "uint",
    [ModifierType.Int32]: "int",
    [ModifierType.UInt16]: "ushort",
    [ModifierType.Int16]: "short",
    [ModifierType.Float]: "float",
    [ModifierType.Double]: "double",
};

const isDefault = (v) => v === 0 || v === false || v === undefined;

export class IniModifierCollection {
    constructor() {
        this._dicts = new Map(); // type -> Map<string, value>
    }

    _dict(type) {
        let d = this._dicts.get(type);
        if (d === undefined) {
            d = new Map();
            this._dicts.set(type, d);
        }
        return d;
    }

    contains(key) {
        for (const d of this._dicts.values()) if (d.has(key)) return true;
        return false;
    }

    add(container, outlineValue, isChartFile) {
        const { output, type } = outlineValue;
        switch (type) {
            case ModifierType.String:
                this._dict(type).set(output, R.extractText(container, isChartFile));
                break;
            case ModifierType.UInt64:
            case ModifierType.Int64:
            case ModifierType.UInt32:
            case ModifierType.Int32:
            case ModifierType.UInt16:
            case ModifierType.Int16:
            case ModifierType.Float:
            case ModifierType.Double: {
                let value = R.tryExtract(container, EXTRACT_TYPE[type]);
                if (value === null) value = 0;
                this._dict(type).set(output, value);
                break;
            }
            case ModifierType.Bool:
                this._dict(type).set(output, R.extractBoolean(container));
                break;
            case ModifierType.Int64Array: {
                let i641 = R.tryExtract(container, "long");
                let i642;
                if (i641 !== null) {
                    R.skipWhitespaceAndEquals(container);
                    i642 = R.tryExtract(container, "long");
                    if (i642 === null) i642 = -1;
                } else {
                    i641 = -1;
                    i642 = -1;
                }
                this._dict(type).set(output, [i641, i642]);
                break;
            }
            default:
                break;
        }
    }

    // Union(source): existing non-default values win
    union(source) {
        for (const [type, srcDict] of source._dicts) {
            const dest = this._dict(type);
            for (const [key, value] of srcDict) {
                const existing = dest.get(key);
                if (type === ModifierType.String) {
                    if (existing === undefined || existing === "") dest.set(key, value);
                } else if (type === ModifierType.Int64Array) {
                    if (existing === undefined || (existing[0] === 0 && existing[1] === 0)) dest.set(key, value);
                } else if (existing === undefined || isDefault(existing)) {
                    dest.set(key, value);
                }
            }
        }
    }

    isEmpty() {
        for (const d of this._dicts.values()) if (d.size > 0) return false;
        return true;
    }

    // Extract(key, out value): the value (removed from the collection) or null
    extract(key, type) {
        const d = this._dicts.get(type);
        if (d === undefined || !d.has(key)) return null;
        const value = d.get(key);
        d.delete(key);
        return value;
    }
}

export { TYPE_NAMES };
