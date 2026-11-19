// Ported from YARG.Core Chart/Sync/SyncEvent.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).

import { ChartEvent } from "../events/chartEvent.js";

export class SyncEvent extends ChartEvent {
    constructor(time, tick) {
        super(time, 0, tick, 0);
    }
}
