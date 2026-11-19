// Ported from YARG.Core Chart/Tracks/Lyrics/LyricsPhrase.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).

import { ChartEvent } from "../../events/chartEvent.js";
import { duplicate } from "../../../extensions/collectionExtensions.js";

export class LyricsPhrase extends ChartEvent {
    constructor(time, timeLength, tick, tickLength, lyrics) {
        super(time, timeLength, tick, tickLength);
        this.lyrics = lyrics;
    }

    clone() {
        const p = new LyricsPhrase(this.time, this.timeLength, this.tick, this.tickLength, duplicate(this.lyrics));
        return p;
    }
}
