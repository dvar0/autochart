// Ported from YARG.Core Chart/Sync/TimeSignatureEvent.cs (class TimeSignatureChange)
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).
// Overloads: GetDenominatorBeatProgress / GetMeasureProgress / QuarterTickToMeasureTick /
// MeasureTickToQuarterTick each have a (tick, resolution) and a (tick, nextTimeSig) form. The second
// argument is told apart by type; the `nextTimeSig` forms are suffixed WithNext
// (getDenominatorBeatProgressWithNext, getMeasureProgressWithNext, quarterTickToMeasureTickWithNext,
// measureTickToQuarterTickWithNext).

import { SyncEvent } from "./syncEvent.js";
import { roundToEven, doubleToUInt, lerpUInt, inverseLerpDUInt } from "../../utility/numeric.js";

const imul = (a, b) => Math.imul(a, b) >>> 0;

export class TimeSignatureChange extends SyncEvent {
    static QUARTER_NOTE_DENOMINATOR = 4;
    static MEASURE_RESOLUTION_SCALE = 4;

    constructor(numerator, denominator, time, tick, measureTick, measureCount, denominatorBeatCount,
        quarterNoteCount, interrupted = false) {
        super(time, tick);
        this.numerator = numerator >>> 0;
        this.denominator = denominator >>> 0;
        this.measureCount = measureCount >>> 0;
        this.denominatorBeatCount = denominatorBeatCount >>> 0;
        this.quarterNoteCount = quarterNoteCount;
        this.measureTick = measureTick >>> 0;
        this.isInterrupted = interrupted;
    }

    clone() {
        return new TimeSignatureChange(this.numerator, this.denominator, this.time, this.tick,
            this.measureTick, this.measureCount, this.denominatorBeatCount, this.quarterNoteCount,
            this.isInterrupted);
    }

    static getMeasureTickResolution(quarterResolution) {
        return imul(quarterResolution, TimeSignatureChange.MEASURE_RESOLUTION_SCALE);
    }

    _checkQuarterTick(quarterTick) {
        if (quarterTick < this.tick) throw new RangeError("quarterTick");
    }

    _checkMeasureTick(measureTick) {
        if (measureTick < this.measureTick) throw new RangeError("measureTick");
    }

    _checkInterrupted() {
        if (this.isInterrupted) {
            throw new Error("Interrupted time signatures cannot be used on their own for time calculations or conversions.");
        }
    }

    getTicksPerDenominatorBeat(quarterResolution) {
        return doubleToUInt(imul(quarterResolution, TimeSignatureChange.QUARTER_NOTE_DENOMINATOR) / this.denominator);
    }

    getTicksPerMeasure(quarterResolution) {
        return imul(this.getTicksPerDenominatorBeat(quarterResolution), this.numerator);
    }

    getQuarterNoteProgress(tick, resolution) {
        this._checkQuarterTick(tick);
        return ((tick - this.tick) >>> 0) / resolution;
    }

    getDenominatorBeatProgress(tick, resolution) {
        this._checkInterrupted();
        this._checkQuarterTick(tick);
        return ((tick - this.tick) >>> 0) / this.getTicksPerDenominatorBeat(resolution);
    }

    getMeasureProgress(tick, resolution) {
        this._checkInterrupted();
        this._checkQuarterTick(tick);
        return ((tick - this.tick) >>> 0) / this.getTicksPerMeasure(resolution);
    }

    getDenominatorBeatProgressWithNext(tick, nextTimeSig, resolution) {
        this._checkQuarterTick(tick);
        this._checkQuarterTick(nextTimeSig.tick);

        const beatResolution = this.getTicksPerDenominatorBeat(resolution);
        const distanceToNext = (nextTimeSig.tick - tick) >>> 0;
        if (distanceToNext < beatResolution) {
            const lastBeatTick = (nextTimeSig.tick - beatResolution) >>> 0;
            const progressToLastBeat = ((lastBeatTick - this.tick) >>> 0) / beatResolution;
            const lastBeatProgress = inverseLerpDUInt(lastBeatTick, nextTimeSig.tick, tick);
            return progressToLastBeat + lastBeatProgress;
        }
        return ((tick - this.tick) >>> 0) / beatResolution;
    }

    getMeasureProgressWithNext(tick, nextTimeSig) {
        this._checkQuarterTick(tick);
        this._checkQuarterTick(nextTimeSig.tick);
        return inverseLerpDUInt(this.tick, nextTimeSig.tick, tick);
    }

    quarterTickToMeasureTick(quarterTick, quarterResolution) {
        this._checkInterrupted();
        this._checkQuarterTick(quarterTick);

        const measureResolution = TimeSignatureChange.getMeasureTickResolution(quarterResolution);
        const quarterTicksPerMeasure = this.getTicksPerMeasure(quarterResolution);
        const quarterTickDelta = (quarterTick - this.tick) >>> 0;
        const measureDelta = quarterTickDelta / quarterTicksPerMeasure;
        const measureTickDelta = measureDelta * measureResolution;
        return (this.measureTick + doubleToUInt(roundToEven(measureTickDelta))) >>> 0;
    }

    measureTickToQuarterTick(measureTick, quarterResolution) {
        this._checkInterrupted();
        this._checkMeasureTick(measureTick);

        const measureResolution = TimeSignatureChange.getMeasureTickResolution(quarterResolution);
        const quarterTicksPerMeasure = this.getTicksPerMeasure(quarterResolution);
        const measureTickDelta = (measureTick - this.measureTick) >>> 0;
        const measureDelta = measureTickDelta / measureResolution;
        const quarterTickDelta = measureDelta * quarterTicksPerMeasure;
        return (this.tick + doubleToUInt(roundToEven(quarterTickDelta))) >>> 0;
    }

    quarterTickToMeasureTickWithNext(quarterTick, nextTimeSig) {
        this._checkQuarterTick(quarterTick);
        this._checkQuarterTick(nextTimeSig.tick);

        const measureProgress = inverseLerpDUInt(this.tick, nextTimeSig.tick, quarterTick);
        return lerpUInt(this.measureTick, nextTimeSig.measureTick, measureProgress);
    }

    measureTickToQuarterTickWithNext(measureTick, nextTimeSig) {
        this._checkMeasureTick(measureTick);
        if (nextTimeSig.measureTick < this.measureTick) throw new RangeError("nextTimeSig.MeasureTick");

        const measureProgress = inverseLerpDUInt(this.measureTick, nextTimeSig.measureTick, measureTick);
        return lerpUInt(this.tick, nextTimeSig.tick, measureProgress);
    }

    equals(other) {
        return this.equalsEvent(other) &&
            this.numerator === other.numerator &&
            this.denominator === other.denominator &&
            this.measureTick === other.measureTick &&
            this.measureCount === other.measureCount &&
            this.denominatorBeatCount === other.denominatorBeatCount &&
            this.quarterNoteCount === other.quarterNoteCount;
    }
}
