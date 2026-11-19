// Ported from YARG.Core Chart/Events/RangeShift.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).

import { ChartEvent } from "./chartEvent.js";

export class RangeShift extends ChartEvent {
    constructor(time, timeLength, tick, tickLength, range, size) {
        super(time, timeLength, tick, tickLength);
        this.range = range | 0;
        this.size = size | 0;
    }

    clone() {
        return new RangeShift(this.time, this.timeLength, this.tick, this.tickLength, this.range, this.size);
    }
}
