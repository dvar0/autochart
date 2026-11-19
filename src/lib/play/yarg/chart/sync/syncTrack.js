// Ported from YARG.Core Chart/Sync/SyncTrack.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).
//
// Overloads:
//   GenerateBeatlines(uint lastTick, keepExisting)                 -> generateBeatlines
//   GenerateBeatlines(double endTime, keepExisting)                -> generateBeatlinesFromTime
//   GenerateBeatlines(uint, power, type, keepExisting)             -> generateBeatlinesWithDelegates
//   GenerateBeatlines(double, power, type, keepExisting)           -> generateBeatlinesFromTimeWithDelegates
//   TickToTime(uint[, TempoChange]) / TimeToTick(double[, TempoChange]): optional second argument
//   Get{Strong,Weak}BeatPosition / GetDenominatorBeatPosition / GetQuarterNotePosition /
//   GetMeasurePosition(double time) -> ...FromTime
// Tempo and time signature ticks never repeat, so the (unstable in C#) List.Sort calls in the
// constructor are reproduced with a stable sort.

import { BeatlineType, Beatline } from "./beatline.js";
import { TimeSignatureChange } from "./timeSignatureEvent.js";
import { duplicate } from "../../extensions/collectionExtensions.js";
import * as CE from "../events/chartEventExtensions.js";
import { inverseLerpDUInt, doubleToUInt } from "../../utility/numeric.js";

const imul = (a, b) => Math.imul(a, b) >>> 0;
const byTick = (x, y) => (x.tick < y.tick ? -1 : x.tick > y.tick ? 1 : 0);

export class SyncTrack {
    constructor(resolution, tempos = null, timeSignatures = null, beatlines = null) {
        this.resolution = resolution >>> 0;
        this.tempos = [];
        this.timeSignatures = [];
        this.strongBeatlines = [];
        this.beatlines = [];

        if (tempos !== null) {
            this.tempos = tempos;
            this.timeSignatures = timeSignatures;
            this.beatlines = beatlines;
            this._refreshStrongBeats();
            this.tempos.sort(byTick);
            this.timeSignatures.sort(byTick);
        }
    }

    get measureResolution() {
        return TimeSignatureChange.getMeasureTickResolution(this.resolution);
    }

    clone() {
        return new SyncTrack(
            this.resolution,
            duplicate(this.tempos),
            duplicate(this.timeSignatures),
            duplicate(this.beatlines),
        );
    }

    finishLoading(lastTick) {
        if (this.beatlines == null || this.beatlines.length < 1) {
            this.generateBeatlines(lastTick);
        }
        if (this.strongBeatlines.length < 1) {
            this._refreshStrongBeats();
        }
    }

    generateBeatlinesFromTime(endTime, keepExisting = false) {
        this.generateBeatlines(this.timeToTick(endTime), keepExisting);
    }

    generateBeatlines(lastTick, keepExisting = false) {
        const getBeatlinePower = (_currentTimeSig) => 0;
        const getBeatlineType = (currentTimeSig, beatlineCount) => {
            const strongStep = 4;
            if (currentTimeSig.numerator === 0) throw new Error("DivideByZeroException");
            const measureBeatCount = beatlineCount % currentTimeSig.numerator;
            const strongRate = currentTimeSig.denominator <= 4 || currentTimeSig.denominator < strongStep
                ? 1
                : Math.trunc(currentTimeSig.denominator / strongStep);

            if (currentTimeSig.numerator === 1) {
                if (beatlineCount < 1) return BeatlineType.Measure;
                return (beatlineCount % strongRate) === 0 ? BeatlineType.Strong : BeatlineType.Weak;
            }

            if (measureBeatCount === 0) return BeatlineType.Measure;

            if (currentTimeSig.denominator <= 4 || currentTimeSig.denominator < strongStep) {
                return BeatlineType.Strong;
            }

            if ((measureBeatCount % strongRate) === 0) {
                if (measureBeatCount === currentTimeSig.numerator - 1) return BeatlineType.Weak;
                return BeatlineType.Strong;
            }
            return BeatlineType.Weak;
        };
        this.generateBeatlinesWithDelegates(lastTick, getBeatlinePower, getBeatlineType, keepExisting);
    }

    generateBeatlinesFromTimeWithDelegates(endTime, getBeatlinePower, getBeatlineType, keepExisting = false) {
        this.generateBeatlinesWithDelegates(this.timeToTick(endTime), getBeatlinePower, getBeatlineType, keepExisting);
    }

    generateBeatlinesWithDelegates(lastTick, getBeatlinePower, getBeatlineType, keepExisting = false) {
        lastTick = (lastTick + 1) >>> 0;

        let lastBeatlineTick = 0;
        if (!keepExisting) {
            this.beatlines.length = 0;
            if (this.resolution === 0) throw new Error("DivideByZeroException");
        } else {
            if (this.beatlines.length > 0) {
                lastBeatlineTick = this.beatlines[this.beatlines.length - 1].tick;
            }
            if (lastTick <= lastBeatlineTick) return;
        }

        let tempoIndex = 0;
        let timeSigIndex = 0;
        let currentTimeSig = this.timeSignatures[timeSigIndex++];

        const generateBeatsForTimeSignature = (timeSignature, startTick, endTick) => {
            const beatlineTickFactor = imul(timeSignature.denominator, doubleToUInt(Math.pow(2, getBeatlinePower(timeSignature))));
            if (beatlineTickFactor === 0) throw new Error("DivideByZeroException");
            const beatlineTickRate = Math.trunc(imul(this.resolution, 4) / beatlineTickFactor);
            if (beatlineTickRate === 0) throw new Error("beatline tick rate is zero (would never finish)");

            let beatlineCount = 0;
            let currentTick = startTick;
            let currentTempo = this.tempos[tempoIndex];

            while (currentTick <= endTick) {
                while (tempoIndex < this.tempos.length - 1) {
                    const nextTempo = this.tempos[tempoIndex + 1];
                    if (nextTempo.tick > currentTick) break;
                    currentTempo = nextTempo;
                    tempoIndex++;
                }

                const beatlineType = getBeatlineType(timeSignature, beatlineCount);
                const time = this.tickToTime(currentTick, currentTempo);
                this.beatlines.push(new Beatline(beatlineType, time, currentTick));

                beatlineCount++;
                currentTick = (currentTick + beatlineTickRate) >>> 0;
            }
        };

        for (; timeSigIndex < this.timeSignatures.length; timeSigIndex++) {
            const nextTimeSig = this.timeSignatures[timeSigIndex];
            let startTick = currentTimeSig.tick;
            const endTick = (nextTimeSig.tick - 1) >>> 0;

            if (startTick <= lastBeatlineTick && endTick <= lastBeatlineTick) continue;

            startTick = Math.max(startTick, lastBeatlineTick);
            generateBeatsForTimeSignature(currentTimeSig, startTick, endTick);
            currentTimeSig = nextTimeSig;
        }

        const finalStartTick = Math.max(currentTimeSig.tick, lastBeatlineTick);
        generateBeatsForTimeSignature(currentTimeSig, finalStartTick, lastTick);

        this._refreshStrongBeats();
    }

    _refreshStrongBeats() {
        this.strongBeatlines.length = 0;
        for (const beatline of this.beatlines) {
            if (beatline.type !== BeatlineType.Weak) this.strongBeatlines.push(beatline);
        }
    }

    tickToTime(tick, currentTempo = undefined) {
        if (currentTempo === undefined) {
            currentTempo = CE.lowerBoundElement(this.tempos, tick);
            if (currentTempo == null) return 0;
        }
        return currentTempo.tickToTime(tick, this.resolution);
    }

    timeToTick(time, currentTempo = undefined) {
        if (currentTempo === undefined) {
            if (time < 0) return 0;
            currentTempo = CE.lowerBoundElementFromTime(this.tempos, time);
            if (currentTempo == null) return 0;
        }
        return currentTempo.timeToTick(time, this.resolution);
    }

    quarterTickToMeasureTick(quarterTick) {
        const timeSigIndex = CE.lowerBound(this.timeSignatures, quarterTick);
        if (timeSigIndex < 0) return 0;

        const timeSig = this.timeSignatures[timeSigIndex];
        if (timeSig.isInterrupted) {
            const nextTimeSig = this.timeSignatures[timeSigIndex + 1];
            return timeSig.quarterTickToMeasureTickWithNext(quarterTick, nextTimeSig);
        }
        return timeSig.quarterTickToMeasureTick(quarterTick, this.resolution);
    }

    measureTickToQuarterTick(measureTick) {
        const timeSigIndex = lowerBoundByMeasureTick(this.timeSignatures, measureTick);
        if (timeSigIndex < 0) return 0;

        const timeSig = this.timeSignatures[timeSigIndex];
        if (timeSig.isInterrupted) {
            const nextTimeSig = this.timeSignatures[timeSigIndex + 1];
            return timeSig.measureTickToQuarterTickWithNext(measureTick, nextTimeSig);
        }
        return timeSig.measureTickToQuarterTick(measureTick, this.resolution);
    }

    timeToMeasureTick(time) {
        const quarterTick = this.timeToTick(time);
        return this.quarterTickToMeasureTick(quarterTick);
    }

    measureTickToTime(measureTick) {
        const quarterTick = this.measureTickToQuarterTick(measureTick);
        return this.tickToTime(quarterTick);
    }

    findMinTimeForMeasureTick(targetTick) {
        const approxTime = this.measureTickToTime(targetTick);
        if (this.timeToMeasureTick(approxTime) === targetTick) {
            return this._findMinTimeBackward(approxTime, targetTick);
        }
        return this._binarySearchForTick(targetTick, approxTime);
    }

    _findMinTimeBackward(startTime, targetTick) {
        let low = 0;
        let high = startTime;
        const epsilon = 1e-10;
        while (high - low > epsilon) {
            const mid = (low + high) / 2;
            if (this.timeToMeasureTick(mid) === targetTick) {
                high = mid;
            } else {
                low = mid;
            }
        }
        return high;
    }

    _binarySearchForTick(targetTick, approxTime) {
        let low, high;
        const currentTick = this.timeToMeasureTick(approxTime);
        if (currentTick < targetTick) {
            low = approxTime;
            high = approxTime * 2;
            while (this.timeToMeasureTick(high) < targetTick) {
                low = high;
                high *= 2;
            }
        } else {
            high = approxTime;
            low = approxTime / 2;
            while (this.timeToMeasureTick(low) > targetTick) {
                high = low;
                low /= 2;
            }
        }

        const epsilon = 1e-10;
        while (high - low > epsilon) {
            const mid = (low + high) / 2;
            const midTick = this.timeToMeasureTick(mid);
            if (midTick === targetTick) {
                return this._findMinTimeBackward(mid, targetTick);
            } else if (midTick < targetTick) {
                low = mid;
            } else {
                high = mid;
            }
        }
        return high;
    }

    getStartTime() {
        return 0;
    }

    getEndTime() {
        let totalEndTime = 0;
        totalEndTime = Math.max(CE.getEndTime(this.tempos), totalEndTime);
        totalEndTime = Math.max(CE.getEndTime(this.timeSignatures), totalEndTime);
        return totalEndTime;
    }

    getFirstTick() {
        return 0;
    }

    getLastTick() {
        let totalLastTick = 0;
        totalLastTick = Math.max(CE.getLastTick(this.tempos), totalLastTick);
        totalLastTick = Math.max(CE.getLastTick(this.timeSignatures), totalLastTick);
        return totalLastTick;
    }

    getStrongBeatPosition(quarterTick) {
        const beatIndex = CE.lowerBound(this.strongBeatlines, quarterTick);
        if (beatIndex < 0) return 0;
        if (beatIndex + 1 >= this.strongBeatlines.length) return beatIndex;

        const currentBeat = this.strongBeatlines[beatIndex];
        const nextBeat = this.strongBeatlines[beatIndex + 1];
        return beatIndex + inverseLerpDUInt(currentBeat.tick, nextBeat.tick, quarterTick);
    }

    getWeakBeatPosition(quarterTick) {
        const beatIndex = CE.lowerBound(this.beatlines, quarterTick);
        if (beatIndex < 0) return 0;
        if (beatIndex + 1 >= this.beatlines.length) return beatIndex;

        const currentBeat = this.beatlines[beatIndex];
        const nextBeat = this.beatlines[beatIndex + 1];
        return beatIndex + inverseLerpDUInt(currentBeat.tick, nextBeat.tick, quarterTick);
    }

    getDenominatorBeatPosition(quarterTick) {
        const timeSigIndex = CE.lowerBound(this.timeSignatures, quarterTick);
        if (timeSigIndex < 0) return 0;

        const timeSig = this.timeSignatures[timeSigIndex];
        if (timeSig.isInterrupted) {
            const nextTimeSig = this.timeSignatures[timeSigIndex + 1];
            return timeSig.denominatorBeatCount + timeSig.getDenominatorBeatProgressWithNext(quarterTick, nextTimeSig, this.resolution);
        }
        return timeSig.denominatorBeatCount + timeSig.getDenominatorBeatProgress(quarterTick, this.resolution);
    }

    getQuarterNotePosition(quarterTick) {
        const timeSig = CE.lowerBoundElement(this.timeSignatures, quarterTick);
        if (timeSig == null) return 0;
        return timeSig.quarterNoteCount + timeSig.getQuarterNoteProgress(quarterTick, this.resolution);
    }

    getMeasurePosition(quarterTick) {
        const timeSigIndex = CE.lowerBound(this.timeSignatures, quarterTick);
        if (timeSigIndex < 0) return 0;

        const timeSig = this.timeSignatures[timeSigIndex];
        if (timeSig.isInterrupted) {
            const nextTimeSig = this.timeSignatures[timeSigIndex + 1];
            return timeSig.measureCount + timeSig.getMeasureProgressWithNext(quarterTick, nextTimeSig);
        }
        return timeSig.measureCount + timeSig.getMeasureProgress(quarterTick, this.resolution);
    }

    getStrongBeatPositionFromTime(time) {
        return this.getStrongBeatPosition(this.timeToTick(time));
    }

    getWeakBeatPositionFromTime(time) {
        return this.getWeakBeatPosition(this.timeToTick(time));
    }

    getDenominatorBeatPositionFromTime(time) {
        return this.getDenominatorBeatPosition(this.timeToTick(time));
    }

    getQuarterNotePositionFromTime(time) {
        return this.getQuarterNotePosition(this.timeToTick(time));
    }

    getMeasurePositionFromTime(time) {
        return this.getMeasurePosition(this.timeToTick(time));
    }
}

// TimeSignatures.LowerBound(measureTick, (timeSig, measureTick) => timeSig.MeasureTick.CompareTo(measureTick), before: true)
import { lowerBound as _lowerBound } from "../../extensions/collectionExtensions.js";
function lowerBoundByMeasureTick(timeSignatures, measureTick) {
    return _lowerBound(timeSignatures, measureTick,
        (ts, mt) => (ts.measureTick < mt ? -1 : ts.measureTick > mt ? 1 : 0), true);
}
