// Ported from YARG.Core Engine/Drums/Engines/YargDrumsEngine.cs
// (https://github.com/YARC-Official/YARG.Core, LGPL-3.0).

import { DrumsEngine } from "../drumsEngine.js";
import { BaseEngine } from "../../baseEngine.js";
import { DrumsAction, EliteDrumsAction } from "../../../input/inputActions.js";
import { DrumNoteType, FourLaneDrumPad } from "../../../chart/notes/drumNote.js";
import { Instrument } from "../../../instrumentEnums.js";

const POINTS_PER_NOTE = BaseEngine.POINTS_PER_NOTE;

export class YargDrumsEngine extends DrumsEngine {
    constructor(chart, syncTrack, engineParameters, isBot, isMidiDrumsInput) {
        super(chart, syncTrack, engineParameters, isBot, isMidiDrumsInput);
    }

    mutateStateWithInput(gameInput) {
        // Do not use gameInput.button here!
        // Drum inputs are handled as axes, not buttons, for velocity support.
        // Every button release has its gameInput.axis set to 0, so this works safely.
        if (gameInput.axis > 0) {
            if (this.isMidiDrumsInput) {
                const eliteDrumsAction = gameInput.getAction();
                this.action = this.convertMidiDrumsInput(eliteDrumsAction, this.chart.instrument);
                this.padHit = this.action === null ? null : this.convertInputToPad(this.engineParameters.mode, this.action);
            } else {
                this.action = gameInput.getAction();
                this.padHit = this.convertInputToPad(this.engineParameters.mode, gameInput.getAction());
            }
            this.hitVelocity = gameInput.axis;

            if (this.padHit !== null) {
                this.submitLaneNote(this.padHit);
            }
        }
    }

    // returns DrumsAction? (null for none)
    convertMidiDrumsInput(action, target) {
        if (target === Instrument.FourLaneDrums || target === Instrument.ProDrums) {
            switch (action) {
                case EliteDrumsAction.Kick: return DrumsAction.Kick;
                case EliteDrumsAction.FourLaneRedDrum: return DrumsAction.Drum1;
                case EliteDrumsAction.FourLaneYellowDrum: return DrumsAction.Drum2;
                case EliteDrumsAction.FourLaneBlueDrum: return DrumsAction.Drum3;
                case EliteDrumsAction.FourLaneGreenDrum: return DrumsAction.Drum4;
                case EliteDrumsAction.FourLaneYellowCymbal: return DrumsAction.Cymbal1;
                case EliteDrumsAction.FourLaneBlueCymbal: return DrumsAction.Cymbal2;
                case EliteDrumsAction.FourLaneGreenCymbal: return DrumsAction.Cymbal3;
                default: return null;
            }
        }

        if (target === Instrument.FiveLaneDrums) {
            switch (action) {
                case EliteDrumsAction.Kick: return DrumsAction.Kick;
                case EliteDrumsAction.FiveLaneRedDrum: return DrumsAction.Drum1;
                case EliteDrumsAction.FiveLaneYellowCymbal: return DrumsAction.Cymbal1;
                case EliteDrumsAction.FiveLaneBlueDrum: return DrumsAction.Drum3;
                case EliteDrumsAction.FiveLaneOrangeCymbal: return DrumsAction.Cymbal2;
                case EliteDrumsAction.FiveLaneGreenDrum: return DrumsAction.Drum4;
                default: return null;
            }
        }

        return null;
    }

    updateHitLogic(time) {
        // Update bot (will return if not enabled)
        this.updateBot(time);

        // Only check hit if there are notes left
        if (this.noteIndex < this.notes.length) {
            this.checkForNoteHit();
        } else if (this.action !== null) {
            const padAction = this.action;
            this.onPadHit?.(padAction, false, false, false, DrumNoteType.Neutral, this.hitVelocity ?? 0);
            this.resetPadState();
        }
    }

    checkForNoteHit() {
        const out = { missed: false };

        for (let i = this.noteIndex; i < this.notes.length; i++) {
            const isFirstNoteInWindow = i === this.noteIndex;
            let stopSkipping = false;

            const parentNote = this.notes[i];

            // For drums, each note in the chord are treated separately
            for (const note of parentNote.allNotes) {
                // Miss out the back end
                if (!this.isNoteInWindowOut(note, out)) {
                    const missed = out.missed;

                    // You can't skip ahead if the note is not in the hit window to begin with
                    stopSkipping = true;

                    if (isFirstNoteInWindow && missed) {
                        // If one of the notes in the chord was missed out the back end,
                        // that means all of them would miss.
                        for (const missedNote of parentNote.allNotes) {
                            // Intercept missed note while lane phrase is active and missed note is in forgiveness window
                            if (this.autohitNoteFromLane(missedNote)) {
                                continue;
                            }

                            if (this.autohitNoteFromKickLane(missedNote)) {
                                continue;
                            }

                            // Allow drummers to skip SP activation notes without being penalized.
                            if (missedNote.isStarPowerActivator && this.canStarPowerActivate) {
                                this.hitNote(missedNote, true);
                                continue;
                            }
                            this.missNote(missedNote);
                        }
                    }

                    break;
                }

                // Hit note
                if (this.canNoteBeHit(note)) {
                    const awardVelocityBonus = this.applyVelocity(note);

                    // TODO (C#): Deadly Dynamics modifier check on awardVelocityBonus

                    this.hitNote(note);
                    this.onPadHit?.(this.action, true, awardVelocityBonus, false, note.type, this.hitVelocity ?? 0);

                    if (awardVelocityBonus) {
                        const velocityBonus = (POINTS_PER_NOTE / 2) | 0;
                        this.addScoreInt(velocityBonus);
                        this.engineStats.dynamicsBonus = (this.engineStats.dynamicsBonus + velocityBonus) | 0;

                        if (note.isAccent) {
                            this.engineStats.accentsHit = (this.engineStats.accentsHit + 1) | 0;
                        } else if (note.isGhost) {
                            this.engineStats.ghostsHit = (this.engineStats.ghostsHit + 1) | 0;
                        }
                    }

                    this.resetPadState();

                    // You can't hit more than one note with the same input
                    stopSkipping = true;
                    break;
                }
            }

            if (stopSkipping) {
                break;
            }
        }

        // If no note was hit but the user hit a pad, then over hit
        if (this.padHit !== null) {
            this.onPadHit?.(this.action, false, false, this.activeLaneIncludesNote(this.padHit), DrumNoteType.Neutral, this.hitVelocity ?? 0);
            this.overhit();
            this.resetPadState();
        }
    }

    canNoteBeHit(note) {
        return note.pad === this.padHit || (this.padHit !== null && note.pad === FourLaneDrumPad.Wildcard);
    }

    updateBot(time) {
        if (!this.isBot || this.noteIndex >= this.notes.length) {
            return;
        }

        const note = this.notes[this.noteIndex];

        if (time < note.time) {
            return;
        }

        // Each note in the "chord" is hit separately on drums
        for (const chordNote of note.allNotes) {
            this.action = this.convertPadToAction(this.engineParameters.mode, chordNote.pad);
            this.padHit = chordNote.pad;
            this.checkForNoteHit();
        }
    }

    resetPadState() {
        this.action = null;
        this.padHit = null;
        this.hitVelocity = null;
    }

    autohitNoteFromKickLane(note) {
        if (note.isKickLane) {
            if (note.wasHit || note.wasMissed) {
                return false;
            }

            if (note.time > this.kickLaneAutohitExpireTime) {
                return false;
            }

            if (note.isKickLaneStart) {
                // The autohit window at the end of the previous kick lane overlaps with the start of this one
                // The first note in a lane must be manually hit in order to count
                return false;
            }

            this.hitNote(note);

            return true;
        }

        return false;
    }
}
