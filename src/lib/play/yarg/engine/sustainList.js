// Ported from YARG.Core Engine/SustainList.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).

// C# struct stored in an array and mutated through `ref` (in place). Here every list slot holds one
// ActiveSustain object that is mutated in place; the C# code that copies the struct out
// (`var s = list[i]`, foreach) only reads, so sharing the object is equivalent.
export class ActiveSustain {
    constructor(note) {
        this.note = note;
        this.baseTick = note.tick;
        this.baseScore = 0;

        this.hasFinishedScoring = false;
        this.isLeniencyHeld = false;

        this.leniencyDropTime = -9999;
    }

    getEndTime(syncTrack, sustainBurstThreshold) {
        // Sustain is too short for a burst, so clamp the burst to the start position of the note
        if (sustainBurstThreshold > this.note.tickLength) {
            return this.note.time;
        }

        return syncTrack.tickToTime((this.note.tickEnd - sustainBurstThreshold) >>> 0);
    }
}

export class SustainList {
    constructor(capacity = 0) {
        this._items = new Array(capacity).fill(null);
        this.count = 0;
    }

    // `ref ActiveSustain this[int index]`
    get(index) {
        return this._items[index];
    }

    add(sustain) {
        // Resize the array if necessary
        if (this.count === this._items.length) {
            const newCapacity = this._items.length === 0 ? 1 : this._items.length * 2;
            const newItems = new Array(newCapacity).fill(null);
            for (let i = 0; i < this._items.length; i++) newItems[i] = this._items[i];
            this._items = newItems;
        }

        this._items[this.count++] = sustain;
    }

    removeAt(index) {
        for (let i = index; i < this.count - 1; i++) {
            this._items[i] = this._items[i + 1];
        }

        this.count--;
    }

    clear() {
        this.count = 0;
    }

    // foreach: the C# enumerator re-reads Count and the slot on every step (no version check), so a
    // modification during enumeration is not an error. Mirrors that.
    *[Symbol.iterator]() {
        let index = 0;
        while (index < this.count) {
            const current = this._items[index];
            index++;
            yield current;
        }
    }
}
