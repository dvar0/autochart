// Ported from YARG.Core Chart/Tracks/Lyrics/LyricsTrack.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).

import { duplicate } from "../../../extensions/collectionExtensions.js";

export class LyricsTrack {
    constructor(phrases = []) {
        this.phrases = phrases;
    }

    get isEmpty() { return this.phrases.length === 0; }

    getStartTime() {
        let totalStartTime = 0;
        if (this.phrases.length > 0) totalStartTime = Math.min(this.phrases[0].time, totalStartTime);
        return totalStartTime;
    }

    getEndTime() {
        let totalEndTime = 0;
        if (this.phrases.length > 0) totalEndTime = Math.max(this.phrases[this.phrases.length - 1].timeEnd, totalEndTime);
        return totalEndTime;
    }

    getFirstTick() {
        let totalFirstTick = 0;
        if (this.phrases.length > 0) totalFirstTick = Math.min(this.phrases[0].tick, totalFirstTick);
        return totalFirstTick;
    }

    getLastTick() {
        let totalLastTick = 0;
        if (this.phrases.length > 0) totalLastTick = Math.max(this.phrases[this.phrases.length - 1].tickEnd, totalLastTick);
        return totalLastTick;
    }

    clone() {
        return new LyricsTrack(duplicate(this.phrases));
    }
}
