// Ported from YARG.Core Engine/EngineTimer.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).

const NOT_STARTED = Number.MAX_VALUE; // double.MaxValue

// C# struct. Copy semantics: use clone() wherever the C# code copies it (returning it from a method,
// assigning it to another variable); engine fields are mutated in place (the C# `ref`/field accesses).
export class EngineTimer {
    static NOT_STARTED = NOT_STARTED;

    // new EngineTimer(name, threshold). Called with no arguments it gives default(EngineTimer):
    // everything zero/null (the speed is 0, not 1; the start time is 0, not NOT_STARTED).
    constructor(name, threshold) {
        if (name === undefined && threshold === undefined) {
            this._startTime = 0;
            this._speed = 0;
            this.timeThreshold = 0;
            this.name = null;
            this.isActive = false;
            return;
        }
        this._startTime = NOT_STARTED;
        this._speed = 1.0;

        this.name = name;
        this.timeThreshold = threshold;

        this.isActive = false;
    }

    clone() {
        const t = new EngineTimer();
        t._startTime = this._startTime;
        t._speed = this._speed;
        t.timeThreshold = this.timeThreshold;
        t.name = this.name;
        t.isActive = this.isActive;
        return t;
    }

    get speedAdjustedThreshold() {
        return this.timeThreshold * this._speed;
    }

    get startTime() {
        return this._startTime;
    }

    get endTime() {
        return this._startTime + this.timeThreshold * this._speed;
    }

    start(currentTime) {
        this._startTime = currentTime;
        this.isActive = true;
    }

    startWithOffset(currentTime, offset) {
        this._startTime = EngineTimer.startWithOffsetStatic(currentTime, this.timeThreshold * this._speed, offset);
        this.isActive = true;
    }

    // Disable(currentTime, early): in C# this only does trace-level sanity assertions besides clearing IsActive.
    disable(currentTime, early = false) {
        this.isActive = false;
    }

    reset() {
        this._startTime = NOT_STARTED;
        this.isActive = false;
    }

    isExpired(currentTime) {
        return currentTime >= this.endTime;
    }

    setSpeed(speed) {
        this._speed = speed;
    }

    // static Start(ref double startTime, double currentTime): returns the new start time
    static startStatic(currentTime) {
        return currentTime;
    }

    // static StartWithOffset(ref double startTime, currentTime, threshold, offset): returns the new start time
    static startWithOffsetStatic(currentTime, threshold, offset) {
        const diff = Math.abs(threshold - offset);
        return currentTime - diff;
    }

    // static Reset(ref double startTime): returns the new start time (NOT_STARTED)
    static resetStatic() {
        return NOT_STARTED;
    }
}
