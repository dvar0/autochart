// Ported from YARG.Core Chart/Sync/Beatline.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).

import { SyncEvent } from "./syncEvent.js";

export const BeatlineType = Object.freeze({
    Measure: 0,
    Strong: 1,
    Weak: 2,
});

export class Beatline extends SyncEvent {
    constructor(type, time, tick) {
        super(time, tick);
        this.type = type;
    }

    clone() {
        return new Beatline(this.type, this.time, this.tick);
    }

    equals(other) {
        return this.equalsEvent(other) && this.type === other.type;
    }
}
