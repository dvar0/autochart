// Ported from YARG.Core's Moonscraper chart parser Events/MoonObject.cs (BSD-3-Clause, Alexander Ong).
// Nested C# types are static members: MoonObject.ID.

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export class MoonObject {
    static ID = Object.freeze({
        TimeSignature: 0,
        BPM: 1,
        Anchor: 2,
        Beat: 3,
        Text: 4,
        Venue: 5,
        Note: 6,
        Phrase: 7,
        Animation: 8,
    });

    constructor(id, tick) {
        this.classID = id;
        this.tick = tick >>> 0;
    }

    clone() { return this.cloneImpl(); }
    cloneImpl() { throw new Error("abstract"); }

    valueEquals(obj) {
        return this.tick === obj.tick && this.classID === obj.classID;
    }

    insertionEquals(obj) {
        return this.insertionCompareTo(obj) === 0;
    }

    insertionCompareTo(obj) {
        const tickComp = cmp(this.tick, obj.tick);
        if (tickComp !== 0) return tickComp;
        const idComp = cmp(this.classID, obj.classID);
        if (idComp !== 0) return idComp;
        return 0;
    }
}
