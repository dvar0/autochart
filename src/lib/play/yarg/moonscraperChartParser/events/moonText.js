// Ported from YARG.Core's Moonscraper chart parser Events/MoonText.cs (BSD-3-Clause, Alexander Ong).
// string.Compare(string, string) is culture sensitive in C#; it is approximated here with an
// en-US collator (ordinal order differs from it for mixed-case text).

import { MoonObject } from "./moonObject.js";

let collator = null;
function cultureCompare(a, b) {
    if (a === b) return 0;
    if (collator === null) collator = new Intl.Collator("en-US");
    const c = collator.compare(a, b);
    return c < 0 ? -1 : c > 0 ? 1 : 0;
}

export class MoonText extends MoonObject {
    constructor(title, position, id = MoonObject.ID.Text) {
        super(id, position);
        this.text = title;
    }

    valueEquals(obj) {
        const baseEq = super.valueEquals(obj);
        if (!baseEq || !(obj instanceof MoonText)) return baseEq;
        return this.text === obj.text;
    }

    insertionCompareTo(obj) {
        const baseComp = super.insertionCompareTo(obj);
        if (baseComp !== 0 || !(obj instanceof MoonText)) return baseComp;
        return cultureCompare(this.text, obj.text);
    }

    cloneImpl() {
        return new MoonText(this.text, this.tick);
    }
}
