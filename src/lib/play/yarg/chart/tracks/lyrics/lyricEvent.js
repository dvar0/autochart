// Ported from YARG.Core Chart/Tracks/Lyrics/LyricEvent.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).
// Constructor overloads: (flags, text, time, tick, isCensorable) is the constructor, the time-length variant is
// createWithLength, the copy constructor is clone().

import { ChartEvent } from "../../events/chartEvent.js";
import { LyricSymbolFlags } from "./lyricSymbols.js";

export class LyricEvent extends ChartEvent {
    constructor(flags, text, time, tick, isCensorable = false) {
        super(time, 0, tick, 0);
        this._flags = flags;
        this.text = text;
        this.isCensorable = isCensorable;
    }

    // LyricEvent(flags, text, time, timeLength, tick, tickLength)
    static createWithLength(flags, text, time, timeLength, tick, tickLength) {
        const ev = new LyricEvent(flags, text, time, tick, false);
        ev.timeLength = timeLength;
        ev.tickLength = tickLength >>> 0;
        return ev;
    }

    get flags() { return this._flags; }
    get joinWithNext() { return (this._flags & LyricSymbolFlags.JoinWithNext) !== 0; }
    get hyphenateWithNext() { return (this._flags & LyricSymbolFlags.HyphenateWithNext) !== 0; }
    get joinOrHyphenateWithNext() { return this.joinWithNext || this.hyphenateWithNext; }
    get nonPitched() { return (this._flags & LyricSymbolFlags.NonPitched) !== 0; }
    get pitchSlide() { return (this._flags & LyricSymbolFlags.PitchSlide) !== 0; }
    get harmonyHidden() { return (this._flags & LyricSymbolFlags.HarmonyHidden) !== 0; }
    get staticShift() { return (this._flags & LyricSymbolFlags.StaticShift) !== 0; }

    clone() {
        const ev = new LyricEvent(this._flags, this.text, this.time, this.tick, this.isCensorable);
        ev.timeLength = this.timeLength;
        ev.tickLength = this.tickLength;
        return ev;
    }
}
