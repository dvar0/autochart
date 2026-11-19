// Ported from YARG.Core Engine/Guitar/GuitarEngine.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).

import { BaseEngine } from "../baseEngine.js";
import { BaseEngineGeneric } from "../baseEngineGeneric.js";
import { EngineTimer } from "../engineTimer.js";
import { GuitarStats } from "./guitarStats.js";
import { GuitarAction } from "../../input/inputActions.js";
import { roundToEven } from "../../utility/mathUtil.js";

const POINTS_PER_NOTE = BaseEngine.POINTS_PER_NOTE;

export class GuitarEngine extends BaseEngineGeneric {
    // Mask of all the solo buttons in bit math
    static SOLO_MASK = 31744;

    static OPEN_MASK = 64;

    constructor(chart, syncTrack, engineParameters, isBot) {
        super(chart, syncTrack, engineParameters, false, isBot);

        this.strumLeniencyTimer = new EngineTimer("Strum Leniency", engineParameters.strumLeniency);
        this.hopoLeniencyTimer = new EngineTimer("HOPO Leniency", engineParameters.hopoLeniency);

        this.getWaitCountdowns(this.notes);
    }

    // C# field initializers (see BaseEngine._initFields for why this is a method)
    _initFields() {
        super._initFields();

        this.onOverstrum = null;

        this.effectiveButtonMask = GuitarEngine.OPEN_MASK; // byte
        this.inputButtonMask = 0; // ushort
        this.lastButtonMask = 0; // byte

        this.standardButtonHeld = false;

        this.hasFretted = false;
        this.hasStrummed = false;
        this.hasTapped = true;
        this.hasWhammied = false;

        this.isFretPress = false;

        this.wasNoteGhosted = false;

        // EngineTimer structs: default(EngineTimer) until the constructor assigns the real ones
        // (the base constructor's Reset() runs before that and resets these default timers).
        this.hopoLeniencyTimer = new EngineTimer();
        this.strumLeniencyTimer = new EngineTimer();

        this.frontEndExpireTime = 0;
    }

    createEngineStats() {
        return new GuitarStats();
    }

    getHopoLeniencyTimer() {
        return this.hopoLeniencyTimer.clone();
    }

    getStrumLeniencyTimer() {
        return this.strumLeniencyTimer.clone();
    }

    getFrontEndExpireTime() {
        return this.frontEndExpireTime;
    }

    generateQueuedUpdates(nextTime) {
        super.generateQueuedUpdates(nextTime);
        const previousTime = this.currentTime;

        // Check all timers
        if (this.hopoLeniencyTimer.isActive) {
            if (this.isTimeBetween(this.hopoLeniencyTimer.endTime, previousTime, nextTime)) {
                this.queueUpdateTime(this.hopoLeniencyTimer.endTime, "HOPO Leniency End");
            }
        }

        if (this.strumLeniencyTimer.isActive) {
            if (this.isTimeBetween(this.strumLeniencyTimer.endTime, previousTime, nextTime)) {
                this.queueUpdateTime(this.strumLeniencyTimer.endTime, "Strum Leniency End");
            }
        }
    }

    reset(keepCurrentButtons = false) {
        const buttons = this.effectiveButtonMask;

        this.effectiveButtonMask = GuitarEngine.OPEN_MASK;

        this.hasFretted = false;
        this.hasStrummed = false;
        this.hasTapped = true;

        this.wasNoteGhosted = false;

        this.strumLeniencyTimer.reset();
        this.hopoLeniencyTimer.reset();

        this.frontEndExpireTime = 0;

        this.activeSustains.clear();

        super.reset(keepCurrentButtons);

        if (keepCurrentButtons) {
            this.effectiveButtonMask = buttons;
        }
    }

    overstrum() {
        const OPEN_MASK = GuitarEngine.OPEN_MASK;

        // Can't overstrum before first note is hit/missed
        if (this.noteIndex === 0) {
            return;
        }

        // Cancel overstrum if past last note and no active sustains
        if (this.noteIndex >= this.chart.notes.length && this.activeSustains.count === 0) {
            return;
        }

        // Cancel overstrum if WaitCountdown is active
        if (this.isWaitCountdownActive) {
            return;
        }

        // Prevent overstrum if the current ButtonMask satisfies the active lane
        const laneMask = this.getLaneMask();
        if (this.activeLaneIncludesNote(laneMask)) {
            this.updateLaneAutohitExpireTime();
            return;
        }

        // Prevent overstrum too close to a lane. Unlike the Keys and Drums engines, use the lenient
        // version which doesn't enforce the correct fretting; the player has the flexibility to adjust
        // their fretting hand.
        if (this.isInLaneLeniencyWindow()) {
            return;
        }

        // Prevent overstrum during coda
        if (this.isCodaActive) {
            return;
        }

        if (this.codaHasStarted) {
            this.codas[this.currentCodaIndex].overhit();
        }

        // Break all active sustains
        for (let i = 0; i < this.activeSustains.count; i++) {
            const sustain = this.activeSustains.get(i);
            this.activeSustains.removeAt(i);
            i--;

            const finalScore = this.calculateSustainPoints(sustain, this.currentTick);
            this.engineStats.committedScore = (this.engineStats.committedScore + (Math.ceil(finalScore) | 0)) | 0;
            this.onSustainEnd?.(sustain.note, this.currentTime, sustain.hasFinishedScoring);
        }

        if (this.noteIndex < this.notes.length) {
            // Don't remove the phrase if the current note being overstrummed is the start of a phrase
            if (!this.notes[this.noteIndex].isStarPowerStart) {
                this.stripStarPower(this.notes[this.noteIndex]);
            }
        }

        this.resetCombo();
        this.engineStats.overstrums = (this.engineStats.overstrums + 1) | 0;

        this.updateMultiplier();

        this.onOverstrum?.();
    }

    canSustainHold(note) {
        const OPEN_MASK = GuitarEngine.OPEN_MASK;

        const mask = note.isDisjoint ? note.disjointMask : note.noteMask;

        let buttonsMasked = this.effectiveButtonMask; // byte
        if ((mask & OPEN_MASK) !== 0) {
            buttonsMasked = (buttonsMasked | OPEN_MASK) & 0xff;
        }

        const extendedSustainHold = (mask & buttonsMasked) === mask;

        // Open chord
        if ((note.parentOrSelf.noteMask & OPEN_MASK) !== 0 && note.parentOrSelf.noteMask !== OPEN_MASK
            && (note.disjointMask & OPEN_MASK) !== 0) {
            if (note.isDisjoint || note.isExtendedSustain) {
                return true;
            }
        }

        return note.isExtendedSustain ? extendedSustainHold : this.canNoteBeHit(note);
    }

    hitNote(note) {
        if (note.wasHit || note.wasMissed) {
            return;
        }

        note.setHitState(true, true);

        // Cancel the rest of hit logic during BRE phrase, but still resolve any
        // previous notes skipped by an out-of-order BRE hit (mirror of the drums
        // fix) — otherwise NoteIndex strands on the already-hit note and the engine
        // soft-locks for the rest of the song.
        // Key on CodaHasStarted, not IsCodaActive (see DrumsEngine.HitNote): a finale charted
        // exactly on the BRE-end tick is judged (hit/miss) after the coda's EndTime, where
        // IsCodaActive is already false.
        if (this.codaHasStarted && note.isBigRockEnding) {
            this.skipPreviousNotes(note);
            super.hitNote(note);
            return;
        }

        // Detect if the last note(s) were skipped
        const skipped = this.skipPreviousNotes(note);

        if (note.isStarPower) {
            if (this.engineStats.isStarPowerActive && this.engineParameters.noStarPowerOverlap) {
                this.stripStarPower(note);
            } else if (note.isStarPowerEnd) {
                this.awardStarPower(note);
                this.engineStats.starPowerPhrasesHit = (this.engineStats.starPowerPhrasesHit + 1) | 0;
            }
        }

        this.incrementCombo();

        this.engineStats.incrementNotesHit(note, this.currentTime);

        this.updateMultiplier();

        this.addScore(note);

        if (note.isDisjoint) {
            for (const chordNote of note.allNotes) {
                if (!chordNote.isSustain) {
                    continue;
                }

                this.startSustain(chordNote);
            }
        } else if (note.isSustain) {
            this.startSustain(note);
        }

        this.wasNoteGhosted = false;

        this.onNoteHit?.(this.noteIndex, note);
        super.hitNote(note);
    }

    missNote(note) {
        if (note.wasHit || note.wasMissed) {
            return;
        }

        // BRE notes can't be missed during coda section
        if (this.codaHasStarted && note.isBigRockEnding) {
            note.setHitState(true, true);
            super.hitNote(note);
            return;
        }

        note.setMissState(true, true);

        if (note.isStarPower) {
            this.stripStarPower(note);
        }

        this.wasNoteGhosted = false;

        this.resetCombo();

        this.updateMultiplier();

        this.onNoteMissed?.(this.noteIndex, note);
        super.missNote(note);
    }

    // AddScore(GuitarNote note)
    addScore(note) {
        const notePoints = Math.imul(POINTS_PER_NOTE, (1 + note.childNotes.length) | 0);
        this.engineStats.noteScore = (this.engineStats.noteScore + notePoints) | 0;
        this.addScoreInt(notePoints);
    }

    updateMultiplier() {
        const previousMultiplier = this.engineStats.scoreMultiplier;
        super.updateMultiplier();
        const newMultiplier = this.engineStats.scoreMultiplier;

        // Rebase sustains when the multiplier changes so that
        // there aren't huge jumps in points on extended sustains
        if (newMultiplier !== previousMultiplier) {
            // Temporarily reset multiplier to calculate score correctly
            this.engineStats.scoreMultiplier = previousMultiplier;
            this.rebaseSustains(this.currentTick);
            this.engineStats.scoreMultiplier = newMultiplier;
        }
    }

    activeLaneIncludesNote(mask) {
        if (!this.isLaneActive) {
            return false;
        }

        if (this.requiredLaneNote === this.wildcardMask) {
            return true;
        }

        if (this.maskIsMultiFret(this.requiredLaneNote)) { // Active lane is chord tremolo
            if (mask === this.requiredLaneNote) {
                // All frets held are an exact match
                return true;
            }
        } else { // Active lane is a single fret
            const heldMSB = this.getMostSignificantBit(mask);
            if (heldMSB === this.getMostSignificantBit(this.requiredLaneNote)
                || (this.nextTrillNote !== -1 && heldMSB === this.getMostSignificantBit(this.nextTrillNote))) {
                // The right-most held fret matches the active lane
                return true;
            }
        }

        return false;
    }

    setSpeed(speed) {
        super.setSpeed(speed);
        this.hopoLeniencyTimer.setSpeed(speed);
        this.strumLeniencyTimer.setSpeed(speed);
    }

    // sealed override; returns [baseScore, noteScore]
    calculateChartScores() {
        let baseScore = 0;
        let noteScore = 0;
        let combo = 0;
        let multiplier;
        for (const note of this.notes) {
            // Exclude BRE notes from base score calculation since they can't be scored
            if (note.isBigRockEnding) {
                continue;
            }

            // Get the current multiplier given the current combo
            multiplier = Math.min(((combo / 10) | 0) + 1, this.baseParameters.maxMultiplier);
            const pointsForNote = POINTS_PER_NOTE * (1 + note.childNotes.length);
            baseScore += multiplier * pointsForNote;
            noteScore += pointsForNote;

            const pointsForSustain = Math.ceil(note.tickLength / this.ticksPerSustainPoint);
            baseScore += multiplier * pointsForSustain;
            noteScore += pointsForSustain;
            combo++;
            // If a note is disjoint, each sustain is counted separately.
            if (note.isDisjoint) {
                const seenNoteTicks = new Set();
                for (const child of note.childNotes) {
                    const pointsForDisjoint = Math.ceil(child.tickLength / this.ticksPerSustainPoint);
                    baseScore += multiplier * pointsForDisjoint;
                    noteScore += pointsForDisjoint;
                    // Only increment combo if we haven't already seen a note in that tick
                    if (!seenNoteTicks.has(child.tick)) {
                        combo++;
                        seenNoteTicks.add(child.tick);
                    }
                }
            }
        }

        return [roundToEven(baseScore) | 0, roundToEven(noteScore) | 0];
    }

    toggleFret(fret, active) {
        const OPEN_MASK = GuitarEngine.OPEN_MASK;

        if (active) {
            this.inputButtonMask = (this.inputButtonMask | (1 << fret)) & 0xffff;
        } else {
            this.inputButtonMask = (this.inputButtonMask & ~(1 << fret)) & 0xffff;
        }

        // What we're doing here is transposing bits 10-14 of the input mask down to 0-4 of the effective mask
        // used elsewhere so that solo buttons are treated as if they were regular buttons
        const soloButtonMask = (this.inputButtonMask >> GuitarAction.SoloGreenFret) & 0xff;

        // EffectiveButtonMask is the bitwise or of the low 8 bits of InputButtonMask and soloButtonMask
        this.effectiveButtonMask = (this.inputButtonMask | soloButtonMask) & 0xff;
        this.standardButtonHeld = (this.inputButtonMask & ~OPEN_MASK & ~GuitarEngine.SOLO_MASK) > 0;
    }

    isFretHeld(fret) {
        return (this.effectiveButtonMask & (1 << fret)) !== 0;
    }

    getLaneMask() {
        const OPEN_MASK = GuitarEngine.OPEN_MASK;

        let laneMask = this.effectiveButtonMask; // byte

        for (const sustain of this.activeSustains) {
            // Remove any frets from disjointed sustains
            laneMask = (laneMask & (~sustain.note.noteMask & 0xff)) & 0xff;
        }

        if ((this.requiredLaneNote & OPEN_MASK) !== 0 && this.maskIsMultiFret(this.requiredLaneNote)) {
            // Active tremolo lane is an open chord, add open note to the final mask
            laneMask = (laneMask | OPEN_MASK) & 0xff;
        }

        return laneMask;
    }

    // Parameterless version of the same method found in BaseEngine.Generic, which only cares about proximity to any lane, not the
    // contents of the lane. Used by Guitar engines to allow for fretting flexibility during transitions.
    // (Overload in C#: private IsInLaneLeniencyWindow() vs protected virtual IsInLaneLeniencyWindow(int). Here the
    // guitar engine overrides the same name and ignores any argument.)
    isInLaneLeniencyWindow() {
        if (this.isLaneActive) {
            return false;
        }

        if (
            this.noteIndex < this.notes.length // There is a next note
            && this.notes[this.noteIndex].isLaneStart // That note is a lane start
            && this.notes[this.noteIndex].time - this.currentTime < this.engineParameters.hitWindow.laneProximityProtectionWindow // That lane is starting soon
        ) {
            return true;
        }

        return (
            this.noteIndex > 0 // There is a previous note
            && this.notes[this.noteIndex - 1].isLaneEnd // That note was a lane end
            && this.currentTime - this.notes[this.noteIndex - 1].time < this.engineParameters.hitWindow.laneProximityProtectionWindow // That lane ended recently
        );
    }

    static isFretInput(input) {
        switch (input.action) {
            case GuitarAction.GreenFret:
            case GuitarAction.RedFret:
            case GuitarAction.YellowFret:
            case GuitarAction.BlueFret:
            case GuitarAction.OrangeFret:
            case GuitarAction.SoloGreenFret:
            case GuitarAction.SoloRedFret:
            case GuitarAction.SoloYellowFret:
            case GuitarAction.SoloBlueFret:
            case GuitarAction.SoloOrangeFret:
            case GuitarAction.White3Fret:
                return true;
            default:
                return false;
        }
    }

    isFretInput(input) {
        return GuitarEngine.isFretInput(input);
    }

    static isStrumInput(input) {
        switch (input.action) {
            case GuitarAction.StrumUp:
            case GuitarAction.StrumDown:
                return true;
            default:
                return false;
        }
    }

    isStrumInput(input) {
        return GuitarEngine.isStrumInput(input);
    }

    proximalLaneForgivesInput(inputNote, laneNote) {
        // The guitar engine doesn't require accurate fretting for lane proximity leniency
        return true;
    }
}
