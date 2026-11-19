// Ported from YARG.Core Chart/Events/WaitCountdown.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).

import { ChartEvent } from "./chartEvent.js";

export class WaitCountdown extends ChartEvent {
    static MIN_SECONDS = 9;

    constructor(time, timeLength, tick, tickLength) {
        super(time, timeLength, tick, tickLength);
    }
}
