// Ported from YARG.Core's Moonscraper chart parser MoonSong.cs (BSD-3-Clause, Alexander Ong).
// Overloads: TickToTime(tick[, tempo]) / TimeToTick(time[, tempo]) take an optional tempo.
// Add(Beatline) is addBeatline; the MoonVenue members, Remove*, GetPrevSection, ResolutionScaleRatio
// and the AudioInstrument enum are not ported (unused by the .chart path). insertText/insertSection
// are kept. The ReadOnlyList helper is not ported.

import { MoonChart } from "./moonChart.js";
import { addToEnd, insert } from "./songObjectHelper.js";
import { SyncTrack } from "../chart/sync/syncTrack.js";
import { TempoChange } from "../chart/sync/tempoChange.js";
import { TimeSignatureChange } from "../chart/sync/timeSignatureEvent.js";
import { roundToEven, doubleToUInt } from "../utility/numeric.js";

export class MoonSong {
    // Expert is first: charts[instrument * 4 + difficulty]
    static Difficulty = Object.freeze({ Expert: 0, Hard: 1, Medium: 2, Easy: 3 });

    static MoonInstrument = Object.freeze({
        Guitar: 0,
        GuitarCoop: 1,
        Bass: 2,
        Rhythm: 3,
        Keys: 4,
        Drums: 5,
        GHLiveGuitar: 6,
        GHLiveBass: 7,
        GHLiveRhythm: 8,
        GHLiveCoop: 9,
        ProGuitar_17Fret: 10,
        ProGuitar_22Fret: 11,
        ProBass_17Fret: 12,
        ProBass_22Fret: 13,
        ProKeys: 14,
        Vocals: 15,
        Harmony1: 16,
        Harmony2: 17,
        Harmony3: 18,
        EliteDrums: 19,
    });

    static InstrumentToChartGameMode(instrument) {
        const I = MoonSong.MoonInstrument;
        switch (instrument) {
            case I.Guitar:
            case I.GuitarCoop:
            case I.Bass:
            case I.Rhythm:
            case I.Keys:
                return MoonChart.GameMode.Guitar;
            case I.Drums:
                return MoonChart.GameMode.Drums;
            case I.GHLiveGuitar:
            case I.GHLiveBass:
            case I.GHLiveRhythm:
            case I.GHLiveCoop:
                return MoonChart.GameMode.GHLGuitar;
            case I.ProGuitar_17Fret:
            case I.ProGuitar_22Fret:
            case I.ProBass_17Fret:
            case I.ProBass_22Fret:
                return MoonChart.GameMode.ProGuitar;
            case I.ProKeys:
                return MoonChart.GameMode.ProKeys;
            case I.Vocals:
            case I.Harmony1:
            case I.Harmony2:
            case I.Harmony3:
                return MoonChart.GameMode.Vocals;
            case I.EliteDrums:
                return MoonChart.GameMode.EliteDrums;
            default:
                throw new Error(`Unhandled instrument ${instrument}!`);
        }
    }

    constructor(resolution) {
        this.hopoThreshold = 0;
        this.events = [];
        this.sections = [];
        this.venue = [];
        this.syncTrack = new SyncTrack(resolution);
        this.syncTrack.tempos.push(new TempoChange(120, 0, 0));
        this.syncTrack.timeSignatures.push(new TimeSignatureChange(4, 4, 0, 0, 0, 0, 0, 0));

        const instrumentCount = Object.keys(MoonSong.MoonInstrument).length;
        const difficultyCount = Object.keys(MoonSong.Difficulty).length;
        this.charts = new Array(instrumentCount * difficultyCount);
        for (let i = 0; i < this.charts.length; ++i) {
            const instrument = Math.trunc(i / difficultyCount);
            this.charts[i] = new MoonChart(MoonSong.InstrumentToChartGameMode(instrument));
        }
    }

    get resolution() {
        return this.syncTrack.resolution;
    }

    getChart(instrument, difficulty) {
        return this.charts[instrument * 4 + difficulty];
    }

    chartExistsForInstrument(instrument) {
        for (let d = 0; d < 4; d++) {
            if (!this.getChart(instrument, d).isEmpty) return true;
        }
        return false;
    }

    doesChartExist(instrument, difficulty) {
        return !this.getChart(instrument, difficulty).isEmpty;
    }

    tickToTime(tick, tempo = undefined) {
        return this.syncTrack.tickToTime(tick, tempo);
    }

    timeToTick(time, tempo = undefined) {
        return this.syncTrack.timeToTick(time, tempo);
    }

    _addSyncEvent(events, newEvent) {
        if (events.length < 1) {
            events.push(newEvent);
            return;
        }

        const lastTick = events[events.length - 1].tick;
        if (newEvent.tick === lastTick) {
            events[events.length - 1] = newEvent;
        } else if (newEvent.tick < lastTick) {
            throw new Error(`Out-of-order sync track event at tick ${newEvent.tick}!`);
        } else {
            events.push(newEvent);
        }
    }

    addTempo(bpm, tick) {
        let time = 0;
        if (tick > 0) {
            const previousTempo = this.syncTrack.tempos[this.syncTrack.tempos.length - 1];
            time = this.tickToTime(tick, previousTempo);
        }
        const tempo = new TempoChange(bpm, time, tick);
        this._addSyncEvent(this.syncTrack.tempos, tempo);
    }

    addTimeSignature(numerator, denominator, tick) {
        const sync = this.syncTrack;
        const res = sync.resolution;
        let time = 0;
        let measureTick = 0;
        let measureCount = 0;
        let denominatorBeatCount = 0;
        let quarterNoteCount = 0;
        if (tick > 0) {
            const previousTempo = sync.tempos[sync.tempos.length - 1];
            time = this.tickToTime(tick, previousTempo);

            let previousTimesig = sync.timeSignatures[sync.timeSignatures.length - 1];
            denominatorBeatCount = (previousTimesig.denominatorBeatCount +
                doubleToUInt(roundToEven(previousTimesig.getDenominatorBeatProgress(tick, res)))) >>> 0;
            quarterNoteCount = previousTimesig.quarterNoteCount + previousTimesig.getQuarterNoteProgress(tick, res);

            const ticksPerMeasure = previousTimesig.getTicksPerMeasure(res);
            if (ticksPerMeasure === 0) throw new Error("DivideByZeroException");
            const tickDelta = (tick - previousTimesig.tick) >>> 0;
            const extraTicks = tickDelta % ticksPerMeasure;
            if (extraTicks > 0) {
                const newTick = (tick - extraTicks) >>> 0;
                const newMeasureTick = previousTimesig.quarterTickToMeasureTick(newTick, res);
                const newTime = this.tickToTime(newTick);
                const newMeasureCount = (previousTimesig.measureCount +
                    doubleToUInt(roundToEven(previousTimesig.getMeasureProgress(newTick, res)))) >>> 0;
                const newDenominatorBeatCount = (previousTimesig.denominatorBeatCount +
                    doubleToUInt(roundToEven(previousTimesig.getDenominatorBeatProgress(newTick, res)))) >>> 0;
                const newQuarterNoteCount = previousTimesig.quarterNoteCount +
                    previousTimesig.getQuarterNoteProgress(newTick, res);

                previousTimesig = new TimeSignatureChange(
                    previousTimesig.numerator,
                    previousTimesig.denominator,
                    newTime,
                    newTick,
                    newMeasureTick,
                    newMeasureCount,
                    newDenominatorBeatCount,
                    newQuarterNoteCount,
                    true,
                );
                this._addSyncEvent(sync.timeSignatures, previousTimesig);

                measureTick = (newMeasureTick + sync.measureResolution) >>> 0;
                measureCount = (newMeasureCount + 1) >>> 0;
            } else {
                measureTick = previousTimesig.quarterTickToMeasureTick(tick, res);
                measureCount = (previousTimesig.measureCount +
                    doubleToUInt(roundToEven(previousTimesig.getMeasureProgress(tick, res)))) >>> 0;
            }
        }

        const timeSig = new TimeSignatureChange(
            numerator,
            denominator,
            time,
            tick,
            measureTick,
            measureCount,
            denominatorBeatCount,
            quarterNoteCount,
        );
        this._addSyncEvent(sync.timeSignatures, timeSig);
    }

    addBeatline(beat) {
        this._addSyncEvent(this.syncTrack.beatlines, beat);
    }

    addText(ev) { addToEnd(ev, this.events); }
    addSection(section) { addToEnd(section, this.sections); }
    insertText(ev) { insert(ev, this.events); }
    insertSection(section) { insert(section, this.sections); }
}
