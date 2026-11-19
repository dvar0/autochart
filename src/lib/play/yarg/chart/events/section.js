// Ported from YARG.Core Chart/Events/Section.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).

import { ChartEvent } from "./chartEvent.js";

export class Section extends ChartEvent {
    constructor(name, time, tick) {
        super(time, 0, tick, 0);
        this.name = name;
    }

    clone() {
        return new Section(this.name, this.time, this.tick);
    }
}
