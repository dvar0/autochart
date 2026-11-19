// Ported from YARG.Core Chart/Events/TextEvent.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).

import { ChartEvent } from "./chartEvent.js";

export class TextEvent extends ChartEvent {
    constructor(text, time, tick) {
        super(time, 0, tick, 0);
        this.text = text;
    }

    clone() {
        return new TextEvent(this.text, this.time, this.tick);
    }
}
