// Ported from YARG.Core Chart/Events/CrowdEvent.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).

import { ChartEvent } from "./chartEvent.js";

export const CrowdEventType = Object.freeze({
    State: 0,
    Clap: 1,
});

export class CrowdEvent extends ChartEvent {
    constructor(type, state, clap, time, timeLength, tick, tickLength) {
        super(time, timeLength, tick, tickLength);
        this.type = type;
        this.crowdState = state;
        this.clapState = clap;
    }

    clone() {
        return new CrowdEvent(this.type, this.crowdState, this.clapState, this.time, this.timeLength,
            this.tick, this.tickLength);
    }
}
