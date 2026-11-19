// Ported from YARG.Core Chart/Sync/TempoChange.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).

import { SyncEvent } from "./syncEvent.js";
import { roundToEven, doubleToUInt } from "../../utility/numeric.js";

const SECONDS_PER_MINUTE = 60;

export class TempoChange extends SyncEvent {
    constructor(tempo, time, tick) {
        super(time, tick);
        this.beatsPerMinute = tempo;
    }

    get secondsPerBeat() {
        return SECONDS_PER_MINUTE / this.beatsPerMinute;
    }

    get milliSecondsPerBeat() {
        return Math.trunc(TempoChange.bpmToMicroSeconds(this.beatsPerMinute) / 1000);
    }

    get microSecondsPerBeat() {
        return TempoChange.bpmToMicroSeconds(this.beatsPerMinute);
    }

    clone() {
        return new TempoChange(this.beatsPerMinute, this.time, this.tick);
    }

    _checkTick(tick) {
        if (tick < this.tick) throw new RangeError("tick");
    }

    _checkTime(time) {
        if (time < this.time) throw new RangeError("time");
    }

    // (long) result kept as a JS number
    static bpmToMicroSeconds(tempo) {
        const secondsPerBeat = SECONDS_PER_MINUTE / tempo;
        const microseconds = secondsPerBeat * 1000 * 1000;
        return Math.trunc(microseconds);
    }

    static microSecondsToBpm(usecs) {
        const f = Math.fround;
        // usecs / 1000f / 1000f is float arithmetic
        const secondsPerBeat = f(f(f(usecs) / f(1000)) / f(1000));
        return SECONDS_PER_MINUTE / secondsPerBeat;
    }

    tickToTime(tick, resolution) {
        this._checkTick(tick);
        const tickDelta = (tick - this.tick) >>> 0;
        const beatDelta = tickDelta / resolution;
        const timeDelta = beatDelta * this.secondsPerBeat;
        return this.time + timeDelta;
    }

    timeToTick(time, resolution) {
        this._checkTime(time);
        const timeDelta = time - this.time;
        const beatDelta = timeDelta / this.secondsPerBeat;
        const tickDelta = beatDelta * resolution;
        return (this.tick + doubleToUInt(roundToEven(tickDelta))) >>> 0;
    }

    equals(other) {
        return this.equalsEvent(other) && this.beatsPerMinute === other.beatsPerMinute;
    }
}
