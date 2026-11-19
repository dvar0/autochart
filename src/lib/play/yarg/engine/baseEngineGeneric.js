// Ported from YARG.Core Engine/BaseEngine.Generic.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).
//
// C# BaseEngine<TNoteType, TEngineParams, TEngineStats>. The type arguments become:
//   - TNoteType: nothing (duck typed notes)
//   - TEngineParams: the `engineParameters` constructor argument
//   - TEngineStats: the subclass overrides `createEngineStats()` (C# does `new TEngineStats()`)
//
// Overloads that differ in JS:
//   AddScore(TNoteType note)   -> addScore(note)      (abstract; implemented by the instrument engine)
//   AddScore(int score)        -> addScoreInt(score)
//   IsNoteInWindow(note)             / IsNoteInWindow(note, time)       -> isNoteInWindow(note, time = currentTime)
//   IsNoteInWindow(note, out missed) / (note, out missed, time)         -> isNoteInWindowOut(note, out, time = currentTime)
//                                                                          (sets out.missed; returns the bool)
//   CalculateStarPowerGain(q, last, ref remainder) -> returns [gain, newRemainder]
//   CalculateSustainPoints(ref ActiveSustain sustain, tick) -> calculateSustainPoints(sustain, tick) (sustain is mutated in place)

import { BaseEngine } from "./baseEngine.js";
import { EngineTimer } from "./engineTimer.js";
import { SustainList, ActiveSustain } from "./sustainList.js";
import { SoloSection } from "./soloSection.js";
import { CodaSection } from "./codaSection.js";
import { MathUtil, roundToEven, clamp, doubleToUInt } from "../utility/mathUtil.js";
import { YargMath } from "../yargMath.js";
import { NoteFlags } from "../chart/notes/note.js";
import { PhraseType } from "../chart/events/phrase.js";
import { WaitCountdown } from "../chart/events/waitCountdown.js";

const fround = Math.fround;

const POINTS_PER_NOTE = BaseEngine.POINTS_PER_NOTE;
const POINTS_PER_BEAT = BaseEngine.POINTS_PER_BEAT;
const STAR_POWER_MAX_MEASURES = BaseEngine.STAR_POWER_MAX_MEASURES;
const SUSTAIN_BURST_FRACTION = BaseEngine.SUSTAIN_BURST_FRACTION;

export class BaseEngineGeneric extends BaseEngine {
    constructor(chart, syncTrack, engineParameters, isChordSeparate, isBot) {
        super(syncTrack, isChordSeparate, isBot);

        this.chart = chart;
        this.notes = this.chart.notes;
        this.engineParameters = engineParameters;

        this.starPowerWhammyTimer = new EngineTimer("Star Power Whammy", engineParameters.starPowerWhammyBuffer);

        this.engineStats = this.createEngineStats();
        this.reset();

        this.engineStats.scoreMultiplier = 1;

        this.ticksPerSustainPoint = this.syncTrack.resolution / POINTS_PER_BEAT;
        this.sustainBurstThreshold = Math.floor(this.syncTrack.resolution / SUSTAIN_BURST_FRACTION) >>> 0;

        this.setInitialStats();
    }

    _initFields() {
        super._initFields();

        this.onNoteHit = null;
        this.onNoteMissed = null;

        this.onStarPowerPhraseHit = null;
        this.onStarPowerPhraseMissed = null;

        this.onSustainStart = null;
        this.onSustainEnd = null;

        this.onCountdownChange = null;

        this.activeSustains = new SustainList(10);

        this.whammyTicksRemainder = 0.0;

        this.ticksPerSustainPoint = 0;
        this.sustainBurstThreshold = 0;

        this.engineStats = null;

        this.chart = null;

        this.notes = null;
        this.engineParameters = null;
    }

    // `new TEngineStats()`
    createEngineStats() {
        throw new Error("createEngineStats must be implemented by the instrument engine");
    }

    get baseParameters() {
        return this.engineParameters;
    }

    get baseStats() {
        return this.engineStats;
    }

    get wildcardMask() {
        return -1;
    }

    get noteCount() {
        return this.notes.length;
    }

    // NOT PORTED: ReplaceChart (swapping the difficulty mid-song needs the List<T>.Splice extensions).

    setInitialStats(replacing = false) {
        if (this.treatChordAsSeparate) {
            for (const note of this.notes) {
                // Notes during a BRE don't count for TotalNotes
                // TODO: Gate this behind BRE enablement
                if (note.isBigRockEnding) {
                    continue;
                }

                this.engineStats.totalNotes = (this.engineStats.totalNotes + this.getNumberOfNotes(note)) | 0;
            }
        } else {
            this.engineStats.totalNotes = this.notes.length;

            // Remove BRE notes from TotalNotes
            for (const note of this.notes) {
                if (note.isBigRockEnding) {
                    this.engineStats.totalNotes = (this.engineStats.totalNotes - 1) | 0;
                }
            }
        }

        this.engineStats.totalChords = this.engineStats.totalNotes;

        let starPowerPhrases = 0;
        for (const phrase of this.chart.phrases) {
            if (phrase.type === PhraseType.StarPower) starPowerPhrases++;
        }
        this.engineStats.totalStarPowerPhrases = starPowerPhrases;

        // This method should only rely on the `Notes` property (which is assigned above).
        [this.baseScore, this.baseNoteScore] = this.calculateChartScores();

        if (!replacing) {
            this.solos = this.getSoloSections();
            this.codas = this.getCodaSections();
        }

        this.engineStats.maxSoloBonusPoints = this.calculateTotalSoloBonus();

        this.starScoreThresholds = BaseEngineGeneric.populateStarScoreThresholds(
            this.engineParameters.starMultiplierThresholds,
            this.engineParameters.soloBonusStarMultiplierThresholds,
            this.baseScore, this.engineStats.maxSoloBonusPoints);
    }

    static populateStarScoreThresholds(multiplierThresholds, soloBonusMultiplierThresholds, baseScore, soloScore) {
        const starScoreThresh = new Array(multiplierThresholds.length).fill(0);

        for (let i = 0; i < multiplierThresholds.length; i++) {
            // int * float -> float arithmetic
            const a = fround(fround(baseScore) * multiplierThresholds[i]);
            const b = fround(fround(soloScore) * soloBonusMultiplierThresholds[i]);
            starScoreThresh[i] = Math.floor(fround(a + b)) | 0;
        }

        return starScoreThresh;
    }

    generateQueuedUpdates(nextTime) {
        super.generateQueuedUpdates(nextTime);

        const previousTime = this.currentTime;
        const previousTick = this.currentTick;
        const previousSpTick = this.starPowerTickPosition;

        for (const sustain of this.activeSustains) {
            const burstTime = sustain.getEndTime(this.syncTrack, this.sustainBurstThreshold);
            const endTime = sustain.getEndTime(this.syncTrack, 0);

            const scaledDropLeniency = this.engineParameters.sustainDropLeniency * this.engineParameters.songSpeed;
            const leniencyDropTime = sustain.leniencyDropTime + scaledDropLeniency;

            if (sustain.isLeniencyHeld && this.isTimeBetween(leniencyDropTime, previousTime, nextTime)) {
                this.queueUpdateTime(leniencyDropTime, "Sustain Leniency Drop");
            }

            // Burst time is for scoring, so that scoring finishes at the correct time
            if (this.isTimeBetween(burstTime, previousTime, nextTime)) {
                this.queueUpdateTime(burstTime, "Sustain Burst");
            }

            // The true end of the sustain is for hit logic. Sustains are "kept" even after the burst ticks so must
            // also be handled.
            if (this.isTimeBetween(endTime, previousTime, nextTime)) {
                this.queueUpdateTime(endTime, "Sustain End");
            }
        }

        for (let i = this.noteIndex; i < this.notes.length; i++) {
            const note = this.notes[i];

            const hitWindow = this.engineParameters.hitWindow.calculateHitWindow(this.getAverageNoteDistance(note));

            const noteFrontEnd = note.time + this.engineParameters.hitWindow.getFrontEnd(hitWindow);
            const noteBackEnd = note.time + this.engineParameters.hitWindow.getBackEnd(hitWindow);

            // Note will not reach front end yet
            if (nextTime < noteFrontEnd) {
                break;
            }

            if (!this.isBot) {
                // Earliest the note can be hit
                if (this.isTimeBetween(noteFrontEnd, previousTime, nextTime)) {
                    this.queueUpdateTime(noteFrontEnd, "Note Front End");
                }
            } else {
                if (this.isTimeBetween(note.time, previousTime, nextTime)) {
                    this.queueUpdateTime(note.time, "Bot Note Time");
                }
            }

            // Note will not be out of time on the exact back end
            // So we increment the back end by 1 bit exactly
            // (essentially just 1 epsilon bigger)
            const noteBackEndIncrement = MathUtil.bitIncrement(noteBackEnd);

            if (this.isTimeBetween(noteBackEndIncrement, previousTime, nextTime)) {
                this.queueUpdateTime(noteBackEndIncrement, "Note Back End");
            }
        }

        if (this.starPowerWhammyTimer.isActive) {
            if (this.isTimeBetween(this.starPowerWhammyTimer.endTime, previousTime, nextTime)) {
                this.queueUpdateTime(this.starPowerWhammyTimer.endTime, "Star Power Whammy End");
            }

            if (this.isStarPowerSustainActive()) {
                const lastSpTickAmount = this.baseStats.starPowerTickAmount;
                let spTickAmount = this.baseStats.starPowerTickAmount;

                const maxWhammyTime = Math.min(this.starPowerWhammyTimer.endTime, nextTime);
                const maxWhammySpTick = this.syncTrack.timeToMeasureTick(maxWhammyTime);
                const maxWhammyTick = this.syncTrack.measureTickToQuarterTick(maxWhammySpTick);

                // Simulate whammy gain
                const [whammyGain] = this.calculateStarPowerGain(maxWhammyTick,
                    Math.max(previousTick, this.firstWhammyTick), this.whammyTicksRemainder);
                spTickAmount = (spTickAmount + whammyGain) >>> 0;

                if (this.baseStats.isStarPowerActive) {
                    // Simulate SP drain
                    const spDrain = this.calculateStarPowerDrain(maxWhammySpTick, previousSpTick);

                    // Check if the ticks the player would have drops to zero or less
                    if (spTickAmount <= spDrain) {
                        spTickAmount = 0;

                        this.queueUpdateTime(maxWhammyTime, "SP End Time");
                    } else {
                        spTickAmount = (spTickAmount - spDrain) >>> 0;
                    }
                }

                // Synchronize the point at which SP can be activated
                if (lastSpTickAmount < this.ticksPerHalfSpBar && spTickAmount >= this.ticksPerHalfSpBar) {
                    const ticksToHalfBar = (this.ticksPerHalfSpBar - this.baseStats.starPowerTickAmount) >>> 0;
                    const timeOfHalfBar = this.syncTrack.tickToTime((previousTick + ticksToHalfBar) >>> 0);

                    if (this.isTimeBetween(timeOfHalfBar, previousTime, nextTime)) {
                        this.queueUpdateTime(timeOfHalfBar, "Star Power Half Bar");
                    }
                }

                // If the ticks exceed a full bar, they are capped and this needs to be synchronised
                if (lastSpTickAmount < this.ticksPerFullSpBar && spTickAmount >= this.ticksPerFullSpBar) {
                    this.queueUpdateTime(maxWhammyTime, "SP Bar Cap Time");
                }
            }
        }

        if (this.baseStats.isStarPowerActive) {
            if (this.isTimeBetween(this.starPowerEndTime, previousTime, nextTime)) {
                this.queueUpdateTime(this.starPowerEndTime, "SP End Time");
            }
        }

        if (this.currentWaitCountdownIndex < this.waitCountdowns.length) {
            // Queue updates for countdown start/end/change

            if (this.isWaitCountdownActive) {
                const currentCountdown = this.waitCountdowns[this.currentWaitCountdownIndex];
                const endTime = currentCountdown.timeEnd;

                if (this.isTimeBetween(endTime, previousTime, nextTime)) {
                    this.queueUpdateTime(endTime, "Deactivate Countdown");
                }
            } else {
                let nextCountdownIndex;

                if (previousTime < this.waitCountdowns[this.currentWaitCountdownIndex].time) {
                    // No countdowns are currently displayed
                    // CurrentWaitCountdownIndex has already been incremented for the next countdown
                    nextCountdownIndex = this.currentWaitCountdownIndex;
                } else {
                    // A countdown is currently onscreen, but is past its deactivation time and is fading out
                    // CurrentWaitCountdownIndex will not be incremented until the progress bar no longer needs updating
                    nextCountdownIndex = this.currentWaitCountdownIndex + 1;
                }

                if (nextCountdownIndex < this.waitCountdowns.length) {
                    const nextCountdownStartTime = this.waitCountdowns[nextCountdownIndex].time;

                    if (this.isTimeBetween(nextCountdownStartTime, previousTime, nextTime)) {
                        this.queueUpdateTime(nextCountdownStartTime, "Activate Countdown");
                    }
                }
            }
        }

        if (this.isLaneActive) {
            if (this.isTimeBetween(this.laneAutohitExpireTime, previousTime, nextTime)) {
                this.queueUpdateTime(this.laneAutohitExpireTime, "Potential Lane Expiration Time");
            }
        }
    }

    startWhammyTimer(time) {
        if (!this.starPowerWhammyTimer.isActive) {
            this.firstWhammyTick = this.syncTrack.timeToTick(time);
            this.whammyTicksRemainder = 0;
        }
        this.starPowerWhammyTimer.start(time);
    }

    updateTimeVariables(time) {
        // (C# logs a failure when time < CurrentTime but continues)

        this.lastUpdateTime = this.currentTime;
        this.lastTick = this.currentTick;

        this.currentTime = time;
        this.currentTick = this.getCurrentTick(time);

        // Check to see if a coda has started or ended
        if (this.currentCodaIndex < this.codas.length) {
            if (time >= this.codas[this.currentCodaIndex].startTime && !this.codaHasStarted && !this.inhibitCoda) {
                this.startCoda();
            } else if (time > this.codas[this.currentCodaIndex].endTime && this.isCodaActive) {
                this.isCodaActive = false;
            }
        }

        // Only check for WaitCountdowns in this chart if there are any remaining
        if (this.currentWaitCountdownIndex < this.waitCountdowns.length) {
            const currentCountdown = this.waitCountdowns[this.currentWaitCountdownIndex];

            if (time >= currentCountdown.time) {
                if (time < currentCountdown.timeEnd) {
                    // This countdown should be displayed onscreen
                    if (!this.isWaitCountdownActive) {
                        // Entered new countdown window
                        this.isWaitCountdownActive = true;
                    }

                    this.updateCountdown(currentCountdown.timeLength, currentCountdown.timeEnd);
                } else {
                    if (this.isWaitCountdownActive) {
                        this.isWaitCountdownActive = false;
                    }

                    this.currentWaitCountdownIndex = (this.currentWaitCountdownIndex + 1) | 0;
                }
            }
        }
    }

    allowStarPower(isAllowed) {
        if (isAllowed === this.starPowerIsAllowed) {
            return;
        }

        this.starPowerIsAllowed = isAllowed;

        for (const note of this.notes) {
            if (isAllowed) {
                note.resetFlags();
            } else if (note.isStarPower) {
                note.flags &= ~NoteFlags.StarPower;
                for (const childNote of note.childNotes) {
                    childNote.flags &= ~NoteFlags.StarPower;
                }
            }
        }
    }

    reset(keepCurrentButtons = false) {
        super.reset();

        this.inputQueue.length = 0;

        this.engineStats.reset();

        this.starPowerWhammyTimer.reset();

        for (const note of this.notes) {
            note.resetNoteState();

            if (!this.starPowerIsAllowed && note.isStarPower) {
                note.flags &= ~NoteFlags.StarPower;
                for (const childNote of note.childNotes) {
                    childNote.flags &= ~NoteFlags.StarPower;
                }
            }
        }

        for (const solo of this.solos) {
            solo.notesHit = 0;
            solo.soloBonus = 0;
        }

        for (const coda of this.codas) {
            coda.reset();
        }

        this.getTotalLanes();
    }

    // protected abstract void CheckForNoteHit();
    // protected abstract bool CanNoteBeHit(TNoteType note);
    // protected abstract bool CanSustainHold(TNoteType note);

    hitNote(note) {
        // The coda ends on the final note of the section. That note may be a chord, but the
        // CodaEnd marker sits on a single sub-note, so only end the coda once the whole chord
        // is resolved — otherwise hitting one sub-note (e.g. just the kick) ends the coda early
        // and banks the bonus without the player completing the final chord.
        if (this.codaHasStarted && BaseEngineGeneric.chordHasCodaEnd(note) && note.parentOrSelf.wasFullyHitOrMissed()) {
            this.endCoda();
        }

        if (note.isSolo) {
            this.handleSoloNote(note);
        }

        if (note.parentOrSelf.wasFullyHitOrMissed()) {
            this.advanceToNextNote(note);
        }

        if (!note.isLane || !this.baseParameters.enableLanes) {
            return;
        }

        if (note.isLaneStart) {
            // This was a manually hit lane note while lane behavior was disabled,
            // either IsLaneStart or starting a new combo after a mid-lane miss
            if (note.isTrill && note.nextNote.isTrill) {
                this.requiredLaneNote = note.nextNote.laneNote;
                this.nextTrillNote = note.laneNote;
            } else {
                this.requiredLaneNote = note.laneNote;
            }

            // Future updates during this lane will be handled on SubmitLaneNote inputs
            this.updateLaneAutohitExpireTime();
        } else if (note.isLaneEnd) {
            this.requiredLaneNote = -1;
            this.nextTrillNote = -1;
        }
    }

    // Intercept a missed note while a lane phrase is active
    autohitNoteFromLane(note) {
        // If the note was already hit or missed, don't let the caller attempt to autohit it
        if (note.wasHit || note.wasMissed) {
            return false;
        }

        if (note.time > this.laneAutohitExpireTime) {
            return false;
        }

        if (note.isLane) {
            if (note.isLaneStart) {
                // The autohit window at the end of the previous lane overlaps with the start of this one
                // The first note in a lane must be manually hit in order to count
                return false;
            }

            this.hitNote(note);

            return true;
        }

        return false;
    }

    missNote(note) {
        if (this.codaHasStarted) {
            this.codas[this.currentCodaIndex].missNote();
        }

        // Mirror HitNote: end the coda only once the whole final chord is resolved.
        if (this.codaHasStarted && BaseEngineGeneric.chordHasCodaEnd(note) && note.parentOrSelf.wasFullyHitOrMissed()) {
            this.endCoda();
        }

        if (note.isSolo) {
            this.handleSoloNote(note);
        }

        if (note.parentOrSelf.wasFullyHitOrMissed()) {
            this.advanceToNextNote(note);
        }

        // If that note was the start of a lane, set the lane note values
        if (note.isLaneStart) {
            this.requiredLaneNote = note.laneNote;
            this.nextTrillNote = note.isTremolo ? -1 : note.nextNote.laneNote;
        }

        // If that note was the end of a lane, and we haven't already transitioned into a new lane, then clear the lane note values
        if (note.isLaneEnd && (this.requiredLaneNote === note.laneNote || this.nextTrillNote === note.laneNote)) {
            this.requiredLaneNote = -1;
            this.nextTrillNote = -1;
        }
    }

    submitLaneNote(newNote) {
        if (!this.isLaneActive || this.noteIndex >= this.notes.length) {
            return;
        }

        if (newNote === this.requiredLaneNote || this.requiredLaneNote === this.wildcardMask) {
            // Required input received, extend the lane expiration time
            const currentNote = this.notes[this.noteIndex].parentOrSelf;

            let containsLaneNote = false;
            for (const note of currentNote.allNotes) {
                if (note.isLane) {
                    containsLaneNote = true;
                    break;
                }
            }

            if (!containsLaneNote) {
                // This is either a non-lane note in the middle of the phrase
                // Or we are in overstrum forgiveness window after lane has ended
                return;
            }

            this.updateLaneAutohitExpireTime();

            // Update next required note for trills to ensure alternating inputs
            if (this.nextTrillNote !== -1) {
                [this.requiredLaneNote, this.nextTrillNote] = [this.nextTrillNote, this.requiredLaneNote];
            }
        }
    }

    activeLaneIncludesNote(inputNote) {
        if (!this.isLaneActive) {
            return false;
        }

        if (this.requiredLaneNote === this.wildcardMask) {
            return true;
        }

        if (inputNote === this.requiredLaneNote || (this.nextTrillNote !== -1 && inputNote === this.nextTrillNote)) {
            return true;
        }

        return false;
    }

    // This cares whether the input would satisfy the lane that's providing leniency.
    // Used by Drums and Keys engines to provide forgiveness only for inputs that would satisfy a nearby lane, not for unrelated inputs.
    // Guitar engine has a parameterless version that doesn't check inputs against adjacent lanes
    // (GuitarEngine overrides this method with the same name and ignores the argument).
    isInLaneLeniencyWindow(inputNote) {
        if (this.isLaneActive) {
            return false;
        }

        if (
            this.noteIndex < this.notes.length // There is a next note
            && this.notes[this.noteIndex].isLaneStart // That note is a lane start
            && this.notes[this.noteIndex].time - this.currentTime < this.engineParameters.hitWindow.laneProximityProtectionWindow // That lane is starting soon
            && this.proximalLaneForgivesInput(inputNote, this.notes[this.noteIndex]) // That lane forgives this input
        ) {
            return true;
        }

        return (
            this.noteIndex > 0 // There is a previous note
            && this.notes[this.noteIndex - 1].isLaneEnd // That note was a lane end
            && this.currentTime - this.notes[this.noteIndex - 1].time < this.engineParameters.hitWindow.laneProximityProtectionWindow // That lane ended recently
            && this.proximalLaneForgivesInput(inputNote, this.notes[this.noteIndex - 1]) // That lane forgives this input
        );
    }

    updateLaneAutohitExpireTime() {
        this.laneAutohitExpireTime = this.currentTime + this.engineParameters.hitWindow.laneAutohitWindow;
    }

    skipPreviousNotes(current) {
        let skipped = false;
        let prevNote = current.previousNote;
        while (prevNote != null && !prevNote.wasFullyHitOrMissed()) {
            let laneAutoHit = false;

            if (this.treatChordAsSeparate) {
                for (const chordNote of prevNote.parentOrSelf.allNotes) {
                    if (chordNote.wasHit || chordNote.wasMissed) {
                        continue;
                    }

                    laneAutoHit = this.autohitNoteFromLane(chordNote) || laneAutoHit;
                }
            } else {
                laneAutoHit = this.autohitNoteFromLane(prevNote);
            }

            if (laneAutoHit && prevNote.parentOrSelf.wasFullyHitOrMissed()) {
                // Save this note from being counted as a skip if it satisfies the active lane
                prevNote = prevNote.previousNote;
                continue;
            }

            skipped = true;

            if (!prevNote.wasHit && !prevNote.wasMissed) {
                this.missNote(prevNote);
            }

            if (this.treatChordAsSeparate) {
                for (const child of prevNote.childNotes) {
                    if (child.wasHit || child.wasMissed) {
                        continue;
                    }

                    this.missNote(child);
                }
            }

            prevNote = prevNote.previousNote;
        }

        return skipped;
    }

    // protected abstract void AddScore(TNoteType note);

    // AddScore(int score)
    addScoreInt(score) {
        const scoreMultiplier = Math.imul(score, this.engineStats.scoreMultiplier);

        // scoreMultiplier includes combo+star power score
        this.engineStats.committedScore = (this.engineStats.committedScore + scoreMultiplier) | 0;

        // (float) CommittedScore / BaseNoteScore
        this.engineStats.averageMultiplier = fround(fround(this.engineStats.committedScore) / fround(this.baseNoteScore));

        if (this.engineStats.isStarPowerActive) {
            // Amount of points just from Star Power is half of the current multiplier (8x total -> 4x SP points)
            const spScore = (scoreMultiplier / 2) | 0;

            this.engineStats.starPowerScore = (this.engineStats.starPowerScore + spScore) | 0;
            this.engineStats.bandBonusScore = (this.engineStats.bandBonusScore
                + Math.imul(this.engineStats.bandBonusMultiplier, spScore)) | 0;

            // Subtract score from the note that was just hit to get the multiplier points
            this.engineStats.multiplierScore = (this.engineStats.multiplierScore + ((spScore - score) | 0)) | 0;
        } else {
            this.engineStats.multiplierScore = (this.engineStats.multiplierScore + ((scoreMultiplier - score) | 0)) | 0;
            this.engineStats.bandBonusScore = (this.engineStats.bandBonusScore
                + Math.imul(this.engineStats.bandBonusMultiplier, scoreMultiplier)) | 0;
        }

        this.updateStars();
    }

    handleSoloNote(note) {
        if (!note.isSolo) {
            return;
        }

        if (this.currentSoloIndex >= this.solos.length) {
            // If this happens, something has probably gone wrong
            return;
        }

        if (note.isSoloStart) {
            this.startSolo();
        }

        if (note.wasHit) {
            this.solos[this.currentSoloIndex].notesHit = (this.solos[this.currentSoloIndex].notesHit + 1) | 0;
        }

        if (note.isSoloEnd && note.parentOrSelf.wasFullyHitOrMissed()) {
            this.endSolo();
        }
    }

    updateSustains() {
        this.engineStats.pendingScore = 0;

        let isStarPowerSustainActiveRightNow = false;
        for (let i = 0; i < this.activeSustains.count; i++) {
            const sustain = this.activeSustains.get(i); // `ref var sustain`: mutated in place
            const note = sustain.note;

            isStarPowerSustainActiveRightNow = note.isStarPower || isStarPowerSustainActiveRightNow;

            // If we're close enough to the end of the sustain, finish it
            // Provides leniency for sustains with no gap (and just in general)
            let isBurst;

            // Sustain is too short for a burst
            if (this.sustainBurstThreshold > note.tickLength) {
                isBurst = this.currentTick >= note.tick;
            } else {
                isBurst = this.currentTick >= ((note.tickEnd - this.sustainBurstThreshold) >>> 0);
            }

            const isEndOfSustain = this.currentTick >= note.tickEnd;

            const sustainTick = isBurst || isEndOfSustain ? note.tickEnd : this.currentTick;

            let dropped = false;

            if (!this.canSustainHold(note)) {
                // Currently beind held by sustain drop leniency
                if (sustain.isLeniencyHeld) {
                    if (this.currentTime >= sustain.leniencyDropTime + this.engineParameters.sustainDropLeniency * this.engineParameters.songSpeed) {
                        dropped = true;
                    }
                } else {
                    sustain.isLeniencyHeld = true;
                    sustain.leniencyDropTime = this.currentTime;
                }
            } else {
                sustain.isLeniencyHeld = false;
            }

            // If the sustain has not finished scoring, then we need to calculate the points
            if (!sustain.hasFinishedScoring) {
                // Sustain has reached burst threshold, so all points have been given
                if (isBurst || isEndOfSustain) {
                    sustain.hasFinishedScoring = true;
                }

                // Sustain has ended, so commit the points
                if (dropped || isBurst || isEndOfSustain) {
                    const finalScore = this.calculateSustainPoints(sustain, sustainTick);
                    const points = Math.ceil(finalScore) | 0;

                    this.addScoreInt(points);

                    // SustainPoints must include the multiplier, but NOT the star power multiplier
                    let sustainPoints = Math.imul(points, this.engineStats.scoreMultiplier);
                    if (this.engineStats.isStarPowerActive) {
                        sustainPoints = (sustainPoints / 2) | 0;
                    }

                    this.engineStats.sustainScore = (this.engineStats.sustainScore + sustainPoints) | 0;
                } else {
                    const score = this.calculateSustainPoints(sustain, sustainTick);

                    const sustainPoints = Math.ceil(score) | 0;

                    // It's ok to use multiplier here because PendingScore is only temporary to show the correct
                    // score on the UI.
                    this.engineStats.pendingScore = (this.engineStats.pendingScore
                        + Math.imul(sustainPoints, this.engineStats.scoreMultiplier)) | 0;
                }
            }

            // Only remove the sustain if its dropped or has reached the final tick
            if (dropped || isEndOfSustain) {
                this.endSustain(i, dropped, isEndOfSustain);
                i--;
            }
        }

        this.updateStars();
    }

    startSustain(note) {
        const sustain = new ActiveSustain(note);

        this.activeSustains.add(sustain);

        this.onSustainStart?.(note);
    }

    endSustain(sustainIndex, dropped, isEndOfSustain) {
        const sustain = this.activeSustains.get(sustainIndex);
        this.activeSustains.removeAt(sustainIndex);

        this.onSustainEnd?.(sustain.note, this.currentTime, sustain.hasFinishedScoring);
    }

    updateStarPower() {
        if (this.isStarPowerSustainActive() && this.starPowerWhammyTimer.isActive) {
            const [whammyTicks, remainder] = this.calculateStarPowerGain(this.currentTick,
                Math.max(this.lastTick, this.firstWhammyTick), this.whammyTicksRemainder);
            this.whammyTicksRemainder = remainder;

            if (!this.baseStats.isStarPowerActive && this.baseStats.starPowerTickAmount < this.ticksPerHalfSpBar
                && ((this.baseStats.starPowerTickAmount + whammyTicks) >>> 0) >= this.ticksPerHalfSpBar) {
                this.onStarPowerReady?.();
            }

            // Don't cap until drain has been calculated
            this.baseStats.starPowerTickAmount = (this.baseStats.starPowerTickAmount + whammyTicks) >>> 0;

            this.baseStats.totalStarPowerTicks = (this.baseStats.totalStarPowerTicks + whammyTicks) >>> 0;
            this.baseStats.starPowerWhammyTicks = (this.baseStats.starPowerWhammyTicks + whammyTicks) >>> 0;

            if (this.baseStats.isStarPowerActive) {
                this.updateStarPowerEnds();
            }

            this.baseStats.totalStarPowerBarsFilled = this.baseStats.totalStarPowerTicks / this.ticksPerFullSpBar;
        }

        this.previousStarPowerTickPosition = this.starPowerTickPosition;
        this.starPowerTickPosition = this.syncTrack.quarterTickToMeasureTick(this.currentTick);

        if (this.baseStats.isStarPowerActive) {
            const drain = this.calculateStarPowerDrain(this.starPowerTickPosition, this.previousStarPowerTickPosition);
            if (this.baseStats.starPowerTickAmount <= drain) {
                this.baseStats.starPowerTickAmount = 0;
            } else {
                this.baseStats.starPowerTickAmount = (this.baseStats.starPowerTickAmount - drain) >>> 0;
            }

            const spTimeDelta = this.currentTime - this.starPowerActivationTime;
            this.baseStats.timeInStarPower = spTimeDelta + this.baseTimeInStarPower;
        }

        // Limit amount of ticks to a full bar.
        if (this.baseStats.starPowerTickAmount > this.ticksPerFullSpBar) {
            this.baseStats.starPowerTickAmount = this.ticksPerFullSpBar;

            if (this.baseStats.isStarPowerActive) {
                this.updateStarPowerEnds();
            }
        }

        if (this.baseStats.isStarPowerActive && this.baseStats.starPowerTickAmount === 0) {
            this.releaseStarPower();
        }

        if (this.isStarPowerInputActive && this.canStarPowerActivate) {
            this.activateStarPower();
        }

        if (this.starPowerWhammyTimer.isActive && this.starPowerWhammyTimer.isExpired(this.currentTime)) {
            this.starPowerWhammyTimer.disable(this.currentTime);
        }
    }

    isStarPowerSustainActive() {
        for (const sustain of this.activeSustains) {
            if (sustain.note.isStarPower) {
                return true;
            }
        }

        return false;
    }

    // CalculateStarPowerGain(uint quarterTick, uint lastQuarterTick, ref double tickRemainder)
    // Returns [gain (uint), newRemainder].
    calculateStarPowerGain(quarterTick, lastQuarterTick, tickRemainder) {
        const MAX_BEATS = STAR_POWER_MAX_MEASURES * 4;
        const GAIN_FACTOR = MAX_BEATS / (MAX_BEATS - 2); // - 2 for leniency

        // (quarterTick - lastQuarterTick) is uint arithmetic and wraps when lastQuarterTick is larger
        const gain = ((quarterTick - lastQuarterTick) >>> 0) * GAIN_FACTOR + tickRemainder;
        const rounded = roundToEven(gain);
        const newRemainder = gain - rounded;

        return [doubleToUInt(rounded), newRemainder];
    }

    calculateStarPowerDrain(measureTick, lastMeasureTick) {
        return (measureTick - lastMeasureTick) >>> 0;
    }

    updateStars() {
        // Update which star we're on
        while (this.currentStarIndex < this.starScoreThresholds.length
            && this.engineStats.totalScore > this.starScoreThresholds[this.currentStarIndex]) {
            this.currentStarIndex++;
        }

        // Calculate current star progress
        let progress = 0;
        if (this.currentStarIndex < this.starScoreThresholds.length) {
            const previousPoints = this.currentStarIndex > 0 ? this.starScoreThresholds[this.currentStarIndex - 1] : 0;
            const nextPoints = this.starScoreThresholds[this.currentStarIndex];
            progress = YargMath.inverseLerpF(previousPoints, nextPoints, this.engineStats.totalScore);
        }

        // int + float -> float
        this.engineStats.stars = fround(this.currentStarIndex + progress);
    }

    stripStarPower(note) {
        if (note == null || !note.isStarPower) {
            return;
        }

        // Strip star power from the note and all its children
        note.flags &= ~NoteFlags.StarPower;
        for (const childNote of note.childNotes) {
            childNote.flags &= ~NoteFlags.StarPower;
        }

        // Look back until finding the start of the phrase
        if (!note.isStarPowerStart) {
            let prevNote = note.previousNote;
            while (prevNote != null && prevNote.isStarPower) {
                prevNote.flags &= ~NoteFlags.StarPower;
                for (const childNote of prevNote.childNotes) {
                    childNote.flags &= ~NoteFlags.StarPower;
                }

                if (prevNote.isStarPowerStart) {
                    break;
                }

                prevNote = prevNote.previousNote;
            }
        }

        // Look forward until finding the end of the phrase
        if (!note.isStarPowerEnd) {
            let nextNote = note.nextNote;
            while (nextNote != null && nextNote.isStarPower) {
                nextNote.flags &= ~NoteFlags.StarPower;
                for (const childNote of nextNote.childNotes) {
                    childNote.flags &= ~NoteFlags.StarPower;
                }

                if (nextNote.isStarPowerEnd) {
                    break;
                }

                nextNote = nextNote.nextNote;
            }
        }

        this.onStarPowerPhraseMissed?.(note);
    }

    awardStarPower(note) {
        this.gainStarPower(this.ticksPerQuarterSpBar);

        this.onStarPowerPhraseHit?.(note);
    }

    startSolo() {
        if (this.currentSoloIndex >= this.solos.length) {
            return;
        }

        this.isSoloActive = true;
        this.onSoloStart?.(this.solos[this.currentSoloIndex]);
    }

    endSolo() {
        if (!this.isSoloActive) {
            return;
        }

        const currentSolo = this.solos[this.currentSoloIndex];

        const soloPercentage = currentSolo.notesHit / currentSolo.noteCount;

        if (soloPercentage < 0.6) {
            currentSolo.soloBonus = 0;
        } else {
            const multiplier = clamp((soloPercentage - 0.6) / 0.4, 0, 1);

            // Old engine says this is 200 *, but I'm not sure that's right?? Isn't it 2x the note's worth, not 4x?
            let points = 100 * currentSolo.notesHit * multiplier;

            // Round down to nearest 50 (kinda just makes sense I think?)
            points -= points % 50;

            currentSolo.soloBonus = Math.trunc(points) | 0;
        }

        this.engineStats.soloBonuses = (this.engineStats.soloBonuses + currentSolo.soloBonus) | 0;

        this.isSoloActive = false;

        this.onSoloEnd?.(this.solos[this.currentSoloIndex]);
        this.currentSoloIndex = (this.currentSoloIndex + 1) | 0;
    }

    startCoda() {
        if (this.currentCodaIndex >= this.codas.length) {
            return;
        }

        this.isCodaActive = true;
        this.codaHasStarted = true;
        this.onCodaStart?.(this.codas[this.currentCodaIndex]);
    }

    // The CodaEnd marker is set on a single note; this reports whether that note's
    // chord (parent + children) carries it, so the coda ends on the whole final chord.
    static chordHasCodaEnd(note) {
        for (const chordNote of note.parentOrSelf.allNotes) {
            if (chordNote.isCodaEnd) {
                return true;
            }
        }

        return false;
    }

    endCoda() {
        this.isCodaActive = false;
        this.codaHasStarted = false;
        this.inhibitCoda = true;
        this.onCodaEnd?.(this.codas[this.currentCodaIndex]);
    }

    rebaseSustains(baseTick) {
        this.engineStats.pendingScore = 0;
        for (let i = 0; i < this.activeSustains.count; i++) {
            const sustain = this.activeSustains.get(i); // ref
            // Don't rebase sustains that haven't started yet
            if (baseTick < sustain.baseTick) {
                continue;
            }

            const sustainScore = this.calculateSustainPoints(sustain, baseTick);

            sustain.baseTick = clamp(baseTick, sustain.note.tick, sustain.note.tickEnd);
            sustain.baseScore = sustainScore;
            this.engineStats.pendingScore = (this.engineStats.pendingScore + (Math.trunc(sustainScore) | 0)) | 0;
        }
    }

    updateCountdown(countdownLength, endTime) {
        this.onCountdownChange?.(countdownLength, endTime);
    }

    // sealed override; returns [frontEnd, backEnd]
    calculateHitWindow() {
        const maxWindow = this.engineParameters.hitWindow.maxWindow;

        if (this.noteIndex >= this.notes.length) {
            return [this.engineParameters.hitWindow.getFrontEnd(maxWindow),
                this.engineParameters.hitWindow.getBackEnd(maxWindow)];
        }

        const noteDistance = this.getAverageNoteDistance(this.notes[this.noteIndex]);
        const hitWindow = this.engineParameters.hitWindow.calculateHitWindow(noteDistance);

        return [this.engineParameters.hitWindow.getFrontEnd(hitWindow),
            this.engineParameters.hitWindow.getBackEnd(hitWindow)];
    }

    // protected abstract (int baseScore, int noteScore) CalculateChartScores(); -> returns [baseScore, noteScore]

    // Calculates the total bonus points that could be awarded from solos.
    // This must be called after GetSoloSections.
    calculateTotalSoloBonus() {
        let score = 0;
        for (const solo of this.solos) {
            score = (score + Math.imul(solo.noteCount, 100)) | 0;
        }
        return score;
    }

    isNoteInWindow(note, time = this.currentTime) {
        return this.isNoteInWindowOut(note, null, time);
    }

    // IsNoteInWindow(note, out bool missed, double time): `out` is an object that receives `.missed`
    // (pass null to ignore it).
    isNoteInWindowOut(note, out, time = this.currentTime) {
        let missed = false;

        const hitWindow = this.engineParameters.hitWindow.calculateHitWindow(this.getAverageNoteDistance(note));
        const frontend = this.engineParameters.hitWindow.getFrontEnd(hitWindow);
        const backend = this.engineParameters.hitWindow.getBackEnd(hitWindow);

        let result;
        if (time < note.time + frontend) {
            // Time has not reached the front end of this note
            result = false;
        } else if (time > note.time + backend) {
            // Time has surpassed the back end of this note
            missed = true;
            result = false;
        } else {
            result = true;
        }

        if (out) out.missed = missed;
        return result;
    }

    // ref ActiveSustain: the object is mutated in place
    calculateSustainPoints(sustain, tick) {
        const scoreTick = clamp(tick, sustain.note.tick, sustain.note.tickEnd);

        sustain.note.sustainTicksHeld = (scoreTick - sustain.note.tick) >>> 0;

        // Sustain points are awarded at a constant rate regardless of tempo
        const deltaScore = ((scoreTick - sustain.baseTick) >>> 0) / this.ticksPerSustainPoint;
        return sustain.baseScore + deltaScore;
    }

    advanceToNextNote(note) {
        this.noteIndex = (this.noteIndex + 1) | 0;
        this.reRunHitLogic = true;
    }

    getAverageNoteDistance(note) {
        let previousToCurrent;
        let currentToNext = this.engineParameters.hitWindow.maxWindow / 2;

        if (note.nextNote != null) {
            currentToNext = (note.nextNote.time - note.time) / 2;
        }

        if (note.previousNote != null) {
            previousToCurrent = (note.time - note.previousNote.time) / 2;
        } else {
            previousToCurrent = currentToNext;
        }

        return previousToCurrent + currentToNext;
    }

    getSoloSections() {
        const soloSections = [];

        if (this.notes.length > 0 && this.notes[0].isSolo) {
            this.notes[0].activateFlag(NoteFlags.SoloStart);
        }

        if (this.notes.length > 0 && this.notes[this.notes.length - 1].isSolo) {
            this.notes[this.notes.length - 1].activateFlag(NoteFlags.SoloEnd);
        }

        for (let i = 0; i < this.notes.length; i++) {
            let curr = this.notes[i];
            if (!curr.isSoloStart) {
                continue;
            }

            let soloNoteCount = 0;
            const start = curr.tick;
            while (true) {
                soloNoteCount = (soloNoteCount + this.getNumberOfNotes(curr)) | 0;
                if (curr.isSoloEnd || i + 1 === this.notes.length) {
                    break;
                }
                curr = this.notes[++i];
            }
            soloSections.push(new SoloSection(start, curr.tick, soloNoteCount));
        }
        return soloSections;
    }

    getTotalLanes() {
        this.totalLanes = 0;

        if (this.notes.length === 0) {
            return;
        }

        // Modify lane start and end points if selected practice sections cut off the charted boundaries
        if (this.notes[0].isLane) {
            this.notes[0].activateFlag(NoteFlags.LaneStart);
        }

        if (this.notes[this.notes.length - 1].isLane) {
            this.notes[this.notes.length - 1].activateFlag(NoteFlags.LaneEnd);
        }

        for (let i = 0; i < this.chart.phrases.length; i++) {
            const thisPhrase = this.chart.phrases[i];

            if (thisPhrase.tickEnd < this.notes[0].tick) {
                continue;
            }

            if (thisPhrase.tick > this.notes[this.notes.length - 1].tickEnd) {
                break;
            }

            switch (thisPhrase.type) {
                case PhraseType.TremoloLane:
                case PhraseType.TrillLane:
                    this.totalLanes = (this.totalLanes + 1) >>> 0;
                    break;
            }
        }
    }

    getWaitCountdowns(notes) {
        this.waitCountdowns = [];

        // We need to know when the coda starts so we can suppress the waitcountdown during the coda
        // TODO: This will need to be reworked to support multiple coda sections in a single chart
        let codaTime = Number.MAX_VALUE;

        if (this.codas.length > 0) {
            codaTime = this.codas[0].startTime;
        }

        let latestNoteEndTime = 0;
        let latestNoteEndTick = 0;

        for (const parent of notes) {
            if (parent.time - latestNoteEndTime >= WaitCountdown.MIN_SECONDS) {
                // If this countdown would start after the coda event, don't create it
                if (latestNoteEndTime >= codaTime) {
                    continue;
                }

                let newCountdown;

                // If the countdown would last into a coda, cut it off at the coda start time
                if (parent.time > codaTime) {
                    newCountdown = new WaitCountdown(
                        latestNoteEndTime,
                        codaTime - latestNoteEndTime,
                        latestNoteEndTick,
                        (this.syncTrack.timeToTick(codaTime) - latestNoteEndTick) >>> 0,
                    );
                } else {
                    newCountdown = new WaitCountdown(
                        latestNoteEndTime,
                        parent.time - latestNoteEndTime,
                        latestNoteEndTick,
                        (parent.tick - latestNoteEndTick) >>> 0,
                    );
                }

                this.waitCountdowns.push(newCountdown);
            }

            for (const child of parent.allNotes) {
                latestNoteEndTime = Math.max(latestNoteEndTime, child.timeEnd);
                latestNoteEndTick = Math.max(latestNoteEndTick, child.tickEnd);
            }
        }
    }

    // TODO (C#): Make this abstract and put a GetCodaSections implementation in all engines
    getCodaSections() {
        const codaSections = [];

        for (const phrase of this.chart.phrases) {
            if (phrase.type !== PhraseType.BigRockEnding) {
                continue;
            }

            codaSections.push(new CodaSection(5, phrase.time, phrase.timeEnd));
        }

        return codaSections;
    }

    static maskIsMultiFret(mask) {
        return (mask & (mask - 1)) !== 0;
    }

    maskIsMultiFret(mask) {
        return BaseEngineGeneric.maskIsMultiFret(mask);
    }

    static getMostSignificantBit(mask) {
        // Gets the most significant bit of the mask
        let msbIndex = 0;
        while (mask !== 0) {
            mask >>= 1;
            msbIndex++;
        }

        return msbIndex;
    }

    getMostSignificantBit(mask) {
        return BaseEngineGeneric.getMostSignificantBit(mask);
    }

    // protected abstract bool ProximalLaneForgivesInput(int inputNote, TNoteType laneNote);

    laneIncludesInputNote(inputNote, laneNote) {
        const inputMask = 1 << inputNote;
        const [requiredLaneNote, otherNoteInTrill] = BaseEngineGeneric.getLaneNotes(laneNote);

        if (requiredLaneNote === this.wildcardMask) {
            return true;
        }

        if ((inputMask & requiredLaneNote) !== 0) {
            return true;
        }

        if (otherNoteInTrill !== -1 && ((inputMask & otherNoteInTrill) !== 0)) {
            return true;
        }

        return false;
    }

    // returns [requiredLaneNote, otherNoteInTrill]
    static getLaneNotes(laneNote) {
        const requiredLaneNote = laneNote.laneNote;

        let otherNoteInTrill;

        if (laneNote.isTremolo) {
            otherNoteInTrill = -1;
        } else if (laneNote.isLaneEnd) {
            otherNoteInTrill = laneNote.previousNote.laneNote;
        } else {
            otherNoteInTrill = laneNote.nextNote.laneNote;
        }

        return [requiredLaneNote, otherNoteInTrill];
    }

    getLaneNotes(laneNote) {
        return BaseEngineGeneric.getLaneNotes(laneNote);
    }
}
