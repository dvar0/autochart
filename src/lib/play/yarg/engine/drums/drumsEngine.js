// Ported from YARG.Core Engine/Drums/DrumsEngine.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).
//
// Notes on the translation:
//   - Nullable value types (int? PadHit, float? HitVelocity, DrumsAction? Action) are `null` or a number.
//   - HitNote(note) / HitNote(note, activationAutoHit) are one method: hitNote(note, activationAutoHit = false).
//     The base class calls hitNote(note), which is the C# HitNote(note) override (activationAutoHit = false).
//   - The C# nested enum DrumsEngineParameters.DrumMode is the DrumMode export.
//   - Static protected helpers (IsTomInput, ConvertInputToPad ...) are static methods, with instance wrappers
//     so subclasses can call them without a class prefix like in C#.

import { BaseEngine } from "../baseEngine.js";
import { BaseEngineGeneric } from "../baseEngineGeneric.js";
import { CodaSection } from "../codaSection.js";
import { DrumsStats } from "./drumsStats.js";
import { DrumMode } from "./drumsEngineParameters.js";
import { DrumsAction } from "../../input/inputActions.js";
import { FourLaneDrumPad, FiveLaneDrumPad } from "../../chart/notes/drumNote.js";
import { PhraseType } from "../../chart/events/phrase.js";
import { Difficulty } from "../../instrumentEnums.js";
import { roundToEven } from "../../utility/mathUtil.js";

const fround = Math.fround;

const POINTS_PER_NOTE = BaseEngine.POINTS_PER_NOTE;
const POINTS_PER_PRO_NOTE = BaseEngine.POINTS_PER_PRO_NOTE;

export class DrumsEngine extends BaseEngineGeneric {
    constructor(chart, syncTrack, engineParameters, isBot, isMidiDrumsInput) {
        super(chart, syncTrack, engineParameters, true, isBot);

        switch (this.engineParameters.mode) {
            case DrumMode.NonProFourLane:
            case DrumMode.ProFourLane:
                this._wildcardMask = FourLaneDrumPad.Wildcard;
                break;
            case DrumMode.FiveLane:
                this._wildcardMask = FiveLaneDrumPad.Wildcard;
                break;
            default:
                this._wildcardMask = -1;
                break;
        }

        switch (this.engineParameters.mode) {
            case DrumMode.NonProFourLane:
            case DrumMode.ProFourLane:
                this.kick = FourLaneDrumPad.Kick;
                break;
            case DrumMode.FiveLane:
                this.kick = FiveLaneDrumPad.Kick;
                break;
            default:
                throw new RangeError("Unreachable.");
        }

        for (const note of this.notes) {
            for (const all of note.allNotes) {
                if (all.isAccent) {
                    this.engineStats.totalAccents = (this.engineStats.totalAccents + 1) | 0;
                } else if (all.isGhost) {
                    this.engineStats.totalGhosts = (this.engineStats.totalGhosts + 1) | 0;
                }
            }
        }

        this.getWaitCountdowns(this.notes);
        this.isMidiDrumsInput = isMidiDrumsInput;
    }

    // C# field initializers (see BaseEngine._initFields for why this is a method)
    _initFields() {
        super._initFields();

        this.onOverhit = null;
        this.onPadHit = null;

        this.isKickLaneActive = false;
        this.kickLaneAutohitExpireTime = 0;

        // The integer value for the pad that was inputted this update (int?). null is none, and the value
        // can be based off of FourLaneDrumPad or FiveLaneDrumPad.
        this.padHit = null;

        this.hitVelocity = null; // float?

        this.action = null; // DrumsAction?

        this.isMidiDrumsInput = false;

        // Stores the integer representation of a FourLaneKickPad or FiveLaneKickPad, depending on drum mode
        this.kick = 0;

        this._wildcardMask = 0;
    }

    createEngineStats() {
        return new DrumsStats();
    }

    get wildcardMask() {
        return this._wildcardMask;
    }

    reset(keepCurrentButtons = false) {
        this.padHit = null;
        this.hitVelocity = null;
        this.action = null;

        this.isKickLaneActive = false;
        this.kickLaneAutohitExpireTime = -1;

        super.reset(keepCurrentButtons);
    }

    overhit() {
        // Can't overhit before first note is hit/missed
        if (this.noteIndex === 0) {
            return;
        }

        // Cancel overhit if past last note
        if (this.noteIndex > this.chart.notes.length - 1) {
            return;
        }

        // Cancel overhit if WaitCountdown is active
        if (this.isWaitCountdownActive) {
            return;
        }

        // Cancel overhit during coda
        if (this.isCodaActive) {
            return;
        }

        if (this.padHit !== null && this.activeLaneIncludesNote(this.padHit)) {
            // Do not count this as an overhit if the last pad hit was part of an active lane
            return;
        }

        // Prevent overhit too close to a lane that accepts the overhit
        if (this.padHit !== null && this.isInLaneLeniencyWindow(this.padHit)) {
            return;
        }

        // Fail coda in post-BRE coda section
        if (this.codaHasStarted) {
            this.codas[this.currentCodaIndex].overhit();
        }

        if (this.noteIndex < this.notes.length) {
            // Don't remove the phrase if the current note being overstrummed is the start of a phrase
            if (!this.notes[this.noteIndex].isStarPowerStart) {
                this.stripStarPower(this.notes[this.noteIndex]);
            }
        }

        this.resetCombo();
        this.engineStats.recordOverhit(this.action);

        this.updateMultiplier();

        this.onOverhit?.();
    }

    activeLaneIncludesNote(inputNote) {
        if (inputNote === this.kick) {
            return this.isKickLaneActive;
        }

        return super.activeLaneIncludesNote(inputNote);
    }

    isInLaneLeniencyWindow(inputNote) {
        if (inputNote === this.kick) {
            if (this.isKickLaneActive) {
                return false;
            }

            if (
                this.noteIndex < this.notes.length // There is a next note
                && this.notes[this.noteIndex].isKickLaneStart // That note is a kick lane start
                && this.notes[this.noteIndex].time - this.currentTime < this.engineParameters.hitWindow.laneProximityProtectionWindow // That lane is starting soon
            ) {
                return true;
            }

            return (
                this.noteIndex > 0 // There is a previous note
                && this.notes[this.noteIndex - 1].isKickLaneEnd // That note was a kick lane end
                && this.currentTime - this.notes[this.noteIndex - 1].time < this.engineParameters.hitWindow.laneProximityProtectionWindow // That lane ended recently
            );
        }

        return super.isInLaneLeniencyWindow(inputNote);
    }

    // HitNote(note) and HitNote(note, activationAutoHit)
    hitNote(note, activationAutoHit = false) {
        if (note.wasHit || note.wasMissed) {
            return;
        }

        note.setHitState(true, false);

        // Cancel the rest of hit logic during BRE phrase (no scoring/combo/star power),
        // but still resolve any previous notes that were skipped.
        if (this.codaHasStarted && note.isBigRockEnding) {
            this.skipPreviousNotes(note.parentOrSelf);
            super.hitNote(note);
            return;
        }

        // Detect if the last note(s) were skipped
        this.skipPreviousNotes(note.parentOrSelf);

        if (note.isStarPower) {
            if (this.engineStats.isStarPowerActive && this.engineParameters.noStarPowerOverlap) {
                this.stripStarPower(note);
            }
            // Make sure that the note is fully hit, so the last hit note awards the starpower.
            else if (note.isStarPowerEnd && note.parentOrSelf.wasFullyHit()) {
                this.awardStarPower(note);
                this.engineStats.starPowerPhrasesHit = (this.engineStats.starPowerPhrasesHit + 1) | 0;
            }
        }

        if (!activationAutoHit && note.isStarPowerActivator && this.canStarPowerActivate
            && DrumsEngine.isActivationComplete(note)) {
            this.activateStarPower();
        }

        if (note.isKickLane) {
            if (note.isKickLaneStart) {
                this.isKickLaneActive = true;
                this.updateKickLaneAutohitExpireTime();
            } else if (note.isKickLaneEnd) {
                this.isKickLaneActive = false;
            }
        }

        this.incrementCombo();

        this.engineStats.incrementNotesHit(note, this.currentTime);

        this.updateMultiplier();

        this.addScore(note);

        // If it's an auto hit, act as if it *wasn't* hit visually.
        // Score and such is accounted for above.
        if (!activationAutoHit) {
            this.onNoteHit?.(this.noteIndex, note);
        }

        super.hitNote(note);
    }

    // Check if all activation notes in the note chord have been hit
    static isActivationComplete(drumNote) {
        for (const note of drumNote.parentOrSelf.allNotes) {
            if (note.isStarPowerActivator && !note.wasHit) {
                return false;
            }
        }

        return true;
    }

    applyVelocity(hitNote) {
        // Neutral notes cannot award bonus points here
        if (hitNote.isNeutral) {
            return false;
        }

        // Bots will always hit at a velocity of 1, just give them the bonus
        if (this.isBot) {
            return true;
        }

        // Hit velocity was not recorded for this note, bonus will always be false
        if (this.hitVelocity === null) {
            return false;
        }
        const lastInputVelocity = this.hitVelocity; // float

        hitNote.hitVelocity = lastInputVelocity;

        // Apply bonus points from successful ghost / accent note hits
        let awardThreshold = this.engineParameters.velocityThreshold; // float
        const situationalVelocityWindow = this.engineParameters.situationalVelocityWindow; // float

        let compareNote = hitNote.previousNote;

        while (compareNote != null) {
            if (hitNote.time - compareNote.time > situationalVelocityWindow) {
                // This note is too far in the past to consider for comparison, stop searching
                compareNote = null;
                break;
            }

            if (compareNote.hitVelocity !== null && compareNote.pad === hitNote.pad) {
                // Comparison note is assigned to the same pad and has stored velocity data
                // Stop searching and use this note for comparison
                break;
            }

            compareNote = compareNote.previousNote;
        }

        if (compareNote != null) {
            // compare this note's velocity against the velocity recorded for the last note
            let relativeVelocityThreshold; // float?

            if (compareNote.type === hitNote.type) {
                // Comparison note is the same ghost/accent type as this note
                // If this note was awarded a velocity bonus, allow multiple consecutive hits at the previous velocity
                relativeVelocityThreshold = compareNote.hitVelocity;
            } else {
                // Comparison note is not of the same ghost/accent type as this note
                // Award a velocity bonus if this note was hit with a delta value greater than the previous hit
                relativeVelocityThreshold = compareNote.hitVelocity === null
                    ? null
                    : fround(compareNote.hitVelocity - awardThreshold);
            }

            // Math.Max(float, float)
            awardThreshold = Math.max(awardThreshold, relativeVelocityThreshold ?? 0);
        }

        let awardVelocityBonus = false;

        if (hitNote.isGhost) {
            awardVelocityBonus = lastInputVelocity < awardThreshold;
        } else if (hitNote.isAccent) {
            awardVelocityBonus = lastInputVelocity > fround(1 - awardThreshold);
        }

        return awardVelocityBonus;
    }

    generateQueuedUpdates(nextTime) {
        super.generateQueuedUpdates(nextTime);

        const previousTime = this.currentTime;

        if (this.isKickLaneActive) {
            if (this.isTimeBetween(this.kickLaneAutohitExpireTime, previousTime, nextTime)) {
                this.queueUpdateTime(this.kickLaneAutohitExpireTime, "Potential Lane Expiration Time");
            }
        }
    }

    missNote(note) {
        if (note.wasHit || note.wasMissed) {
            return;
        }

        // BRE notes can't be missed during the coda.
        if (this.codaHasStarted && note.isBigRockEnding) {
            // Resolve the whole chord (parent + children), matching GuitarEngine
            note.setHitState(true, true);
            super.hitNote(note);
            return;
        }

        note.setMissState(true, false);

        if (note.isStarPower) {
            this.stripStarPower(note);
        }

        if (note.isKickLane) {
            if (note.isKickLaneStart) {
                this.isKickLaneActive = true;
            } else if (note.isKickLaneEnd) {
                this.isKickLaneActive = false;
            }
        }

        this.resetCombo();

        this.updateMultiplier();

        this.onNoteMissed?.(this.noteIndex, note);
        super.missNote(note);
    }

    getPointsPerNote() {
        return this.engineParameters.mode === DrumMode.ProFourLane
            ? POINTS_PER_PRO_NOTE
            : POINTS_PER_NOTE;
    }

    addScore(note) {
        const pointsPerNote = this.getPointsPerNote();
        this.addScoreInt(pointsPerNote);
        this.engineStats.noteScore = (this.engineStats.noteScore + pointsPerNote) | 0;
    }

    // returns [baseScore, noteScore]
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
            const scoreForNote = this.getPointsPerNote() * (1 + note.childNotes.length);
            baseScore += multiplier * scoreForNote;
            noteScore += scoreForNote;
            combo += 1 + note.childNotes.length;
        }

        return [roundToEven(baseScore) | 0, roundToEven(noteScore) | 0];
    }

    getCodaSections() {
        const codaSections = [];

        for (const phrase of this.chart.phrases) {
            if (phrase.type === PhraseType.BigRockEnding) {
                codaSections.push(new CodaSection(1, phrase.time, phrase.timeEnd));
            }
        }

        return codaSections;
    }

    static isTomInput(input) {
        switch (input.getAction()) {
            case DrumsAction.RedDrum:
            case DrumsAction.YellowDrum:
            case DrumsAction.BlueDrum:
            case DrumsAction.GreenDrum:
                return true;
            default:
                return false;
        }
    }

    static isCymbalInput(input) {
        switch (input.getAction()) {
            case DrumsAction.YellowCymbal:
            case DrumsAction.BlueCymbal:
            case DrumsAction.OrangeCymbal:
            case DrumsAction.GreenCymbal:
                return true;
            default:
                return false;
        }
    }

    static isKickInput(input) {
        return input.getAction() === DrumsAction.Kick;
    }

    static isNoteInput(input) {
        return DrumsEngine.isTomInput(input) || DrumsEngine.isCymbalInput(input) || DrumsEngine.isKickInput(input);
    }

    isTomInput(input) { return DrumsEngine.isTomInput(input); }
    isCymbalInput(input) { return DrumsEngine.isCymbalInput(input); }
    isKickInput(input) { return DrumsEngine.isKickInput(input); }
    isNoteInput(input) { return DrumsEngine.isNoteInput(input); }

    // Note: DrumsAction.OrangeCymbal and BlueCymbal share the value 5 (C# enum aliases), so the first matching
    // C# switch arm wins exactly like below.
    static convertInputToPad(mode, action) {
        switch (mode) {
            case DrumMode.NonProFourLane:
                switch (action) {
                    case DrumsAction.Kick: return FourLaneDrumPad.Kick;

                    case DrumsAction.RedDrum: return FourLaneDrumPad.RedDrum;
                    case DrumsAction.YellowDrum: return FourLaneDrumPad.YellowDrum;
                    case DrumsAction.BlueDrum: return FourLaneDrumPad.BlueDrum;
                    case DrumsAction.GreenDrum: return FourLaneDrumPad.GreenDrum;

                    case DrumsAction.YellowCymbal: return FourLaneDrumPad.YellowDrum;
                    case DrumsAction.BlueCymbal: return FourLaneDrumPad.BlueDrum;
                    case DrumsAction.GreenCymbal: return FourLaneDrumPad.GreenDrum;

                    case DrumsAction.WildcardPad: return FourLaneDrumPad.Wildcard;

                    default: return -1;
                }
            case DrumMode.ProFourLane:
                switch (action) {
                    case DrumsAction.Kick: return FourLaneDrumPad.Kick;

                    case DrumsAction.RedDrum: return FourLaneDrumPad.RedDrum;
                    case DrumsAction.YellowDrum: return FourLaneDrumPad.YellowDrum;
                    case DrumsAction.BlueDrum: return FourLaneDrumPad.BlueDrum;
                    case DrumsAction.GreenDrum: return FourLaneDrumPad.GreenDrum;

                    case DrumsAction.YellowCymbal: return FourLaneDrumPad.YellowCymbal;
                    case DrumsAction.BlueCymbal: return FourLaneDrumPad.BlueCymbal;
                    case DrumsAction.GreenCymbal: return FourLaneDrumPad.GreenCymbal;

                    case DrumsAction.WildcardPad: return FourLaneDrumPad.Wildcard;

                    default: return -1;
                }
            case DrumMode.FiveLane:
                switch (action) {
                    case DrumsAction.Kick: return FiveLaneDrumPad.Kick;

                    case DrumsAction.RedDrum: return FiveLaneDrumPad.Red;
                    case DrumsAction.BlueDrum: return FiveLaneDrumPad.Blue;
                    case DrumsAction.GreenDrum: return FiveLaneDrumPad.Green;

                    case DrumsAction.YellowCymbal: return FiveLaneDrumPad.Yellow;
                    case DrumsAction.OrangeCymbal: return FiveLaneDrumPad.Orange;

                    case DrumsAction.WildcardPad: return FiveLaneDrumPad.Wildcard;

                    default: return -1;
                }
            default:
                throw new Error("Unreachable.");
        }
    }

    convertInputToPad(mode, action) {
        return DrumsEngine.convertInputToPad(mode, action);
    }

    submitLaneNote(newNote) {
        if (this.noteIndex >= this.notes.length) {
            return;
        }

        if (newNote === this.kick) {
            if (this.isKickLaneActive) {
                const currentNote = this.notes[this.noteIndex].parentOrSelf;

                let containsKickLaneNote = false;
                for (const note of currentNote.allNotes) {
                    if (note.isKickLane) {
                        containsKickLaneNote = true;
                        break;
                    }
                }

                if (!containsKickLaneNote) {
                    // This is either a non-kick in the middle of the kick lane,
                    // or we are in overhit forgiveness window after the kick lane has ended
                    return;
                }

                this.updateKickLaneAutohitExpireTime();
            }
        } else {
            super.submitLaneNote(newNote);
        }
    }

    static convertPadToAction(mode, pad) {
        switch (mode) {
            case DrumMode.NonProFourLane:
                switch (pad) {
                    case FourLaneDrumPad.Kick: return DrumsAction.Kick;

                    case FourLaneDrumPad.RedDrum: return DrumsAction.RedDrum;
                    case FourLaneDrumPad.YellowDrum: return DrumsAction.YellowDrum;
                    case FourLaneDrumPad.BlueDrum: return DrumsAction.BlueDrum;
                    case FourLaneDrumPad.GreenDrum: return DrumsAction.GreenDrum;

                    case FourLaneDrumPad.Wildcard: return DrumsAction.WildcardPad;

                    default: throw new Error("Unreachable.");
                }
            case DrumMode.ProFourLane:
                switch (pad) {
                    case FourLaneDrumPad.Kick: return DrumsAction.Kick;

                    case FourLaneDrumPad.RedDrum: return DrumsAction.RedDrum;
                    case FourLaneDrumPad.YellowDrum: return DrumsAction.YellowDrum;
                    case FourLaneDrumPad.BlueDrum: return DrumsAction.BlueDrum;
                    case FourLaneDrumPad.GreenDrum: return DrumsAction.GreenDrum;

                    case FourLaneDrumPad.YellowCymbal: return DrumsAction.YellowCymbal;
                    case FourLaneDrumPad.BlueCymbal: return DrumsAction.BlueCymbal;
                    case FourLaneDrumPad.GreenCymbal: return DrumsAction.GreenCymbal;

                    case FourLaneDrumPad.Wildcard: return DrumsAction.WildcardPad;

                    default: throw new Error("Unreachable.");
                }
            case DrumMode.FiveLane:
                switch (pad) {
                    case FiveLaneDrumPad.Kick: return DrumsAction.Kick;

                    case FiveLaneDrumPad.Red: return DrumsAction.RedDrum;
                    case FiveLaneDrumPad.Blue: return DrumsAction.BlueDrum;
                    case FiveLaneDrumPad.Green: return DrumsAction.GreenDrum;

                    case FiveLaneDrumPad.Yellow: return DrumsAction.YellowCymbal;
                    case FiveLaneDrumPad.Orange: return DrumsAction.OrangeCymbal;

                    case FiveLaneDrumPad.Wildcard: return DrumsAction.WildcardPad;

                    default: throw new Error("Unreachable.");
                }
            default:
                throw new Error("Unreachable.");
        }
    }

    convertPadToAction(mode, pad) {
        return DrumsEngine.convertPadToAction(mode, pad);
    }

    canSustainHold(_note) {
        throw new Error("InvalidOperationException");
    }

    proximalLaneForgivesInput(inputNote, laneNote) {
        const [requiredLaneNote, otherNoteInTrill] = this.getLaneNotes(laneNote);
        return inputNote === requiredLaneNote
            || (otherNoteInTrill !== -1 && otherNoteInTrill === inputNote)
            || requiredLaneNote === this.wildcardMask;
    }

    updateKickLaneAutohitExpireTime() {
        if (this.chart.difficulty === Difficulty.ExpertPlus) {
            this.kickLaneAutohitExpireTime = this.currentTime + this.engineParameters.hitWindow.laneAutohitWindow;
        } else {
            // When the player has only one pedal, halve the expected input speed for kick lanes
            this.kickLaneAutohitExpireTime = this.currentTime + (this.engineParameters.hitWindow.laneAutohitWindow * 2);
        }
    }
}
