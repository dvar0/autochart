// Ported from YARG.Core Utility/RichTextUtils.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).
// RichTextTags is a plain object of bit flags. They are BigInts, as the C# enum is a ulong.

export const RichTextTags = Object.freeze({
    None: 0n,
    Align: 1n << 0n,
    AllCaps: 1n << 1n,
    Alpha: 1n << 2n,
    Bold: 1n << 3n,
    LineBreak: 1n << 4n,
    Color: 1n << 5n,
    CharSpace: 1n << 6n,
    Font: 1n << 7n,
    FontWeight: 1n << 8n,
    Gradient: 1n << 9n,
    Italics: 1n << 10n,
    Indent: 1n << 11n,
    LineHeight: 1n << 12n,
    LineIndent: 1n << 13n,
    Link: 1n << 14n,
    Lowercase: 1n << 15n,
    Margin: 1n << 16n,
    Mark: 1n << 17n,
    Monospace: 1n << 18n,
    NoParse: 1n << 19n,
    NoBreak: 1n << 20n,
    PageBreak: 1n << 21n,
    HorizontalPosition: 1n << 22n,
    Rotate: 1n << 23n,
    FontSize: 1n << 24n,
    SmallCaps: 1n << 25n,
    HorizontalSpace: 1n << 26n,
    Sprite: 1n << 27n,
    Strikethrough: 1n << 28n,
    Style: 1n << 29n,
    Subscript: 1n << 30n,
    Superscript: 1n << 31n,
    Underline: 1n << 32n,
    Uppercase: 1n << 33n,
    VerticalOffset: 1n << 34n,
    Width: 1n << 35n,
});

// The C# ulong's all-ones value: every tag, and any bit past the last one.
export const ALL_TAGS = (1n << 64n) - 1n;

export const GOOD_TAGS = RichTextTags.Alpha | RichTextTags.Color | RichTextTags.Bold | RichTextTags.Italics |
    RichTextTags.Lowercase | RichTextTags.Uppercase | RichTextTags.SmallCaps | RichTextTags.Strikethrough |
    RichTextTags.Underline | RichTextTags.Subscript | RichTextTags.Superscript;
export const BAD_TAGS = ALL_TAGS & ~GOOD_TAGS;

export const RICH_TEXT_TAGS = [
    ["align", RichTextTags.Align],
    ["allcaps", RichTextTags.AllCaps],
    ["alpha", RichTextTags.Alpha],
    ["b", RichTextTags.Bold],
    ["br", RichTextTags.LineBreak],
    ["color", RichTextTags.Color],
    ["cspace", RichTextTags.CharSpace],
    ["font", RichTextTags.Font],
    ["font-weight", RichTextTags.FontWeight],
    ["gradient", RichTextTags.Gradient],
    ["i", RichTextTags.Italics],
    ["indent", RichTextTags.Indent],
    ["line-height", RichTextTags.LineHeight],
    ["line-indent", RichTextTags.LineIndent],
    ["link", RichTextTags.Link],
    ["lowercase", RichTextTags.Lowercase],
    ["margin", RichTextTags.Margin],
    ["mark", RichTextTags.Mark],
    ["mspace", RichTextTags.Monospace],
    ["noparse", RichTextTags.NoParse],
    ["nobr", RichTextTags.NoBreak],
    ["page", RichTextTags.PageBreak],
    ["pos", RichTextTags.HorizontalPosition],
    ["rotate", RichTextTags.Rotate],
    ["size", RichTextTags.FontSize],
    ["smallcaps", RichTextTags.SmallCaps],
    ["space", RichTextTags.HorizontalSpace],
    ["sprite", RichTextTags.Sprite],
    ["s", RichTextTags.Strikethrough],
    ["style", RichTextTags.Style],
    ["sub", RichTextTags.Subscript],
    ["sup", RichTextTags.Superscript],
    ["u", RichTextTags.Underline],
    ["uppercase", RichTextTags.Uppercase],
    ["voffset", RichTextTags.VerticalOffset],
    ["width", RichTextTags.Width],
];

const STRIP_CACHE = new Map();

function getStripList(excludeTags) {
    let tags = STRIP_CACHE.get(excludeTags);
    if (!tags) {
        tags = [];
        for (const [tagText, tag] of RICH_TEXT_TAGS) {
            if ((excludeTags & tag) !== 0n) {
                tags.push(`<${tagText}=`, `<${tagText}>`, `</${tagText}>`);
            }
        }
        STRIP_CACHE.set(excludeTags, tags);
    }
    return tags;
}

// Removes the tags named by `excludeTags` (every tag by default), keeping the text between them.
export function stripRichTextTags(text, excludeTags = ALL_TAGS) {
    const tags = getStripList(excludeTags);

    let out = "";
    for (let position = 0, nextPosition; position < text.length; position = nextPosition) {
        let end;
        const open = text.indexOf("<", position);
        const close = open === -1 ? -1 : text.indexOf(">", open);
        if (close === -1) {
            if (position === 0) return text;
            nextPosition = end = text.length;
        } else {
            nextPosition = end = close + 1;
            const tag = text.slice(open, end);
            for (const tagText of tags) {
                if (tag.startsWith(tagText)) {
                    end = open;
                    break;
                }
            }
        }
        out += text.slice(position, end);
    }
    return out;
}

const COLOR_TO_HEX_LIST = [
    ["aqua", "<color=#00ffff>"],
    ["black", "<color=#000000>"],
    ["blue", "<color=#0000ff>"],
    ["brown", "<color=#a52a2a>"],
    ["cyan", "<color=#00ffff>"],
    ["darkblue", "<color=#0000a0>"],
    ["fuchsia", "<color=#ff00ff>"],
    ["green", "<color=#008000>"],
    ["grey", "<color=#808080>"],
    ["lightblue", "<color=#add8e6>"],
    ["lime", "<color=#00ff00>"],
    ["magenta", "<color=#ff00ff>"],
    ["maroon", "<color=#800000>"],
    ["navy", "<color=#000080>"],
    ["olive", "<color=#808000>"],
    ["orange", "<color=#ffa500>"],
    ["purple", "<color=#800080>"],
    ["red", "<color=#ff0000>"],
    ["silver", "<color=#c0c0c0>"],
    ["teal", "<color=#008080>"],
    ["white", "<color=#ffffff>"],
    ["yellow", "<color=#ffff00>"],
];

// <color=red> becomes <color=#ff0000>.
export function replaceColorNames(text) {
    let out = "";
    for (let position = 0, nextPosition; position < text.length; position = nextPosition) {
        const open = text.indexOf("<", position);
        const close = open === -1 ? -1 : text.indexOf(">", open);
        if (close === -1) {
            if (position === 0) return text;
            out += text.slice(position);
            break;
        }

        nextPosition = close + 1;

        let found = false;
        let tag = text.slice(open + 1, close);
        if (tag.startsWith("color=")) {
            tag = tag.slice(6);
            // TrimOnce('"'): one quote off each end
            if (tag.startsWith('"')) tag = tag.slice(1);
            if (tag.endsWith('"')) tag = tag.slice(0, -1);
            for (const [original, replacement] of COLOR_TO_HEX_LIST) {
                if (tag === original) {
                    out += text.slice(position, open) + replacement;
                    found = true;
                    break;
                }
            }
        }

        if (!found) out += text.slice(position, close + 1);
    }
    return out;
}
